//! Universal import. Links, files and pasted text from other music apps are turned into one
//! playlist shape (`Parsed`), whatever they came from, then each track is matched against the
//! library and the streaming catalogue (`match_all`).
//!
//! Providers, in the order they are tried:
//! - links: Deezer (public API), YouTube / YouTube Music / Bandcamp / SoundCloud (the bundled
//!   yt-dlp, metadata only), services without a public playlist API (an explanation of which
//!   export to use instead), and any other page (a playlist file it serves, or schema.org
//!   MusicPlaylist / MusicAlbum metadata it publishes);
//! - files and text: Frost JSON, M3U/M3U8, PLS, XSPF, Apple Music / iTunes XML, Spotify account
//!   data JSON, any JSON holding a list of tracks, CSV / TSV with title and artist columns, and
//!   plain lines such as "Artist - Title".

use crate::audio::{valid_id, Resolver};
use crate::library::{self, Hint, LibTrack, Library};
use crate::model::Track;
use crate::playlist::{self, youtube_id, Format};
use crate::{catalog, Engine};
use anyhow::{anyhow, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ITrack {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    /// milliseconds, 0 when unknown
    #[serde(default)]
    pub dur: u64,
    #[serde(default)]
    pub isrc: String,
    /// YouTube video id when the source names one
    #[serde(default)]
    pub vid: String,
    /// local file the source points at
    #[serde(default)]
    pub path: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Parsed {
    pub name: String,
    /// provider id, e.g. "deezer", "m3u", "csv"
    pub source: String,
    /// what the user sees, e.g. "Deezer playlist"
    pub label: String,
    pub art: String,
    pub tracks: Vec<ITrack>,
    pub warnings: Vec<String>,
    /// set when the tracks could not be read: what to export or paste instead
    pub help: String,
}

impl Parsed {
    fn new(name: &str, source: &str, label: &str) -> Parsed {
        Parsed {
            name: name.trim().to_string(),
            source: source.into(),
            label: label.into(),
            ..Default::default()
        }
    }
}

// ------------------------------------------------------------------ text helpers

fn fold(c: char) -> char {
    match c {
        'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' | 'ā' => 'a',
        'é' | 'è' | 'ê' | 'ë' | 'ē' => 'e',
        'í' | 'ì' | 'î' | 'ï' => 'i',
        'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'ø' => 'o',
        'ú' | 'ù' | 'û' | 'ü' => 'u',
        'ñ' => 'n',
        'ç' => 'c',
        'ý' | 'ÿ' => 'y',
        _ => c,
    }
}

/// Lowercase words with accents folded and punctuation dropped.
pub fn words(s: &str) -> Vec<String> {
    let s: String = s
        .to_lowercase()
        .chars()
        .map(|c| {
            let c = fold(c);
            if c.is_alphanumeric() {
                c
            } else {
                ' '
            }
        })
        .collect();
    s.split_whitespace().map(str::to_string).collect()
}

static NOISE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[\(\[\{][^\)\]\}]*\b(official|video|audio|lyrics?|visuali[sz]er|hd|hq|4k|remaster(ed)?|mv|m/v|explicit|clean|feat|ft|featuring|prod|from|music)\b[^\)\]\}]*[\)\]\}]").unwrap()
});
static REMASTER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s+-\s+[^-]*remaster[^-]*$").unwrap());
static FEAT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s+(feat\.?|ft\.?|featuring)\s+.*$").unwrap());

/// Drops "(Official Video)", "feat. X", "- 2011 Remaster" and the like.
pub fn clean_title(s: &str) -> String {
    let s = NOISE.replace_all(s, " ");
    let s = REMASTER.replace(&s, "");
    let s = FEAT.replace(&s, "");
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

const ARTIST_STOP: [&str; 10] = [
    "feat",
    "ft",
    "featuring",
    "the",
    "and",
    "x",
    "with",
    "vevo",
    "official",
    "topic",
];
/// "and" is dropped from titles so "Rock & Roll" and "Rock and Roll" compare equal.
fn title_words(s: &str) -> Vec<String> {
    words(&clean_title(s))
        .into_iter()
        .filter(|w| w != "and")
        .collect()
}
/// Artist words of the wanted track, split into the main artist and everyone listed.
fn artist_words(s: &str) -> (Vec<String>, Vec<String>) {
    let keep = |v: Vec<String>| -> Vec<String> {
        v.into_iter()
            .filter(|w| !ARTIST_STOP.contains(&w.as_str()))
            .collect()
    };
    let main = s
        .split([',', '&', '/', ';'])
        .next()
        .unwrap_or("")
        .split(" feat")
        .next()
        .unwrap_or("");
    (keep(words(main)), keep(words(s)))
}
/// A channel called "AdeleVEVO" or "adeleofficial" still names Adele.
fn names(have: &HashSet<&str>, w: &str) -> bool {
    have.contains(w) || (w.len() >= 4 && have.iter().any(|h| h.starts_with(w)))
}
const VARIANTS: [&str; 13] = [
    "live",
    "cover",
    "karaoke",
    "instrumental",
    "remix",
    "sped",
    "slowed",
    "nightcore",
    "reverb",
    "8d",
    "acoustic",
    "mashup",
    "reaction",
];
pub const SURE: f32 = 0.8;
pub const MAYBE: f32 = 0.55;

/// How well a catalogue entry fits the wanted track, 0..1. Title carries most weight, then
/// artist, then duration; versions the source didn't ask for (live, remix, cover…) are penalised.
pub fn score(want: &ITrack, title: &str, artist: &str, dur_ms: u64) -> f32 {
    let wt = title_words(&want.title);
    if wt.is_empty() {
        return 0.0;
    }
    let (main, wa) = artist_words(&want.artist);
    let ct = title_words(title);
    // featured artists live in the raw title ("Song (feat. X)"), so the artist check reads it too
    let raw = words(title);
    let ca = words(artist);
    let tset: HashSet<&str> = ct.iter().map(String::as_str).collect();
    let anyset: HashSet<&str> = raw.iter().chain(ca.iter()).map(String::as_str).collect();
    let wanted: HashSet<&str> = wt.iter().chain(wa.iter()).map(String::as_str).collect();

    let hit = wt.iter().filter(|w| tset.contains(w.as_str())).count() as f32 / wt.len() as f32;
    let extra =
        ct.iter().filter(|w| !wanted.contains(w.as_str())).count() as f32 / ct.len().max(1) as f32;
    let t = (hit - 0.35 * extra).clamp(0.0, 1.0);
    let a = (!wa.is_empty()).then(|| {
        let all = wa.iter().filter(|w| names(&anyset, w)).count() as f32 / wa.len() as f32;
        let lead = !main.is_empty() && main.iter().all(|w| names(&anyset, w));
        if lead {
            all.max(0.85)
        } else {
            all
        }
    });
    let d = (want.dur > 0 && dur_ms > 0).then(|| {
        let diff = (want.dur as f32 - dur_ms as f32).abs() / 1000.0;
        if diff <= 3.0 {
            1.0
        } else {
            (1.0 - (diff - 3.0) / 27.0).max(0.0)
        }
    });
    let mut s = match (a, d) {
        (Some(a), Some(d)) => 0.5 * t + 0.3 * a + 0.2 * d,
        (Some(a), None) => 0.6 * t + 0.4 * a,
        (None, Some(d)) => 0.75 * t + 0.25 * d,
        (None, None) => t,
    };
    if d == Some(0.0) {
        s *= 0.7;
    }
    // same title, different artist: a different song, never good enough to use
    if a == Some(0.0) {
        s = s.min(MAYBE - 0.05);
    }
    let asked: HashSet<String> = words(&want.title).into_iter().collect();
    let got = words(title);
    if VARIANTS
        .iter()
        .any(|v| got.iter().any(|g| g == v) && !asked.contains(*v))
    {
        s *= 0.75;
    }
    s.clamp(0.0, 1.0)
}

/// "3:45", "1:02:03", "PT3M45S", "225" (seconds) or "225000" (ms) → milliseconds.
pub fn parse_dur(s: &str, ms_hint: bool) -> u64 {
    let s = s.trim();
    if s.is_empty() {
        return 0;
    }
    if let Some(iso) = s.strip_prefix("PT").or_else(|| s.strip_prefix("pt")) {
        let mut total = 0f64;
        let mut num = String::new();
        for c in iso.chars() {
            match c.to_ascii_uppercase() {
                'H' => total += num.parse::<f64>().unwrap_or(0.0) * 3600.0,
                'M' => total += num.parse::<f64>().unwrap_or(0.0) * 60.0,
                'S' => total += num.parse::<f64>().unwrap_or(0.0),
                _ => {
                    num.push(c);
                    continue;
                }
            }
            num.clear();
        }
        return (total * 1000.0) as u64;
    }
    if s.contains(':') {
        let mut total = 0f64;
        for part in s.split(':') {
            total = total * 60.0 + part.trim().parse::<f64>().unwrap_or(0.0);
        }
        return (total * 1000.0) as u64;
    }
    match s.parse::<f64>() {
        Ok(n) if ms_hint || n >= 10_000.0 => n as u64,
        Ok(n) => (n * 1000.0) as u64,
        Err(_) => 0,
    }
}

fn split_artist_title(s: &str) -> (String, String) {
    for sep in [" - ", " – ", " — "] {
        if let Some((a, t)) = s.split_once(sep) {
            if !a.trim().is_empty() && !t.trim().is_empty() {
                return (a.trim().to_string(), t.trim().to_string());
            }
        }
    }
    (String::new(), s.trim().to_string())
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// file:// URIs as Windows or Unix paths; other strings untouched.
fn file_uri_to_path(s: &str) -> String {
    let rest = s
        .strip_prefix("file://localhost")
        .or_else(|| s.strip_prefix("file://"));
    match rest {
        Some(r) => {
            let p = pct_decode(r);
            let b = p.as_bytes();
            if b.len() > 2 && b[0] == b'/' && b[2] == b':' {
                p[1..].to_string()
            } else {
                p
            }
        }
        None => s.to_string(),
    }
}

fn xml_unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let Some(end) = rest.find(';').filter(|&e| e < 12) else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let ent = &rest[1..end];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                u32::from_str_radix(&ent[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if ent.starts_with('#') => ent[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Inner text of the first `<tag>` in `s`.
fn tag<'a>(s: &'a str, name: &str) -> Option<&'a str> {
    let open = format!("<{name}");
    let mut from = 0;
    while let Some(i) = s[from..].find(&open) {
        let at = from + i + open.len();
        let next = s[at..].chars().next()?;
        if next == '>' || next.is_whitespace() {
            let start = at + s[at..].find('>')? + 1;
            let end = start + s[start..].find(&format!("</{name}>"))?;
            return Some(&s[start..end]);
        }
        from = at;
    }
    None
}

fn tag_text(s: &str, name: &str) -> String {
    tag(s, name)
        .map(|t| xml_unescape(t.trim()))
        .unwrap_or_default()
}

// ------------------------------------------------------------------ files and text

/// Text from a file's bytes: UTF-8, UTF-16 (Apple Music's "Unicode Text" export) or Latin-1.
pub fn decode(bytes: &[u8]) -> String {
    let utf16 = |le: bool, b: &[u8]| {
        let u: Vec<u16> = b
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&c| {
                if le {
                    u16::from_le_bytes(c)
                } else {
                    u16::from_be_bytes(c)
                }
            })
            .collect();
        String::from_utf16_lossy(&u)
    };
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return utf16(true, &bytes[2..]);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return utf16(false, &bytes[2..]);
    }
    let sample = &bytes[..bytes.len().min(400)];
    let odd_zeros = sample
        .iter()
        .skip(1)
        .step_by(2)
        .filter(|&&b| b == 0)
        .count();
    if sample.len() > 8 && odd_zeros * 3 > sample.len() / 2 {
        return utf16(true, bytes);
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.trim_start_matches('\u{feff}').to_string(),
        Err(_) => bytes.iter().map(|&b| b as char).collect(),
    }
}

/// Reads any supported file or pasted text. `name` is a file name (or "") used for the
/// playlist name and format hints; `base` resolves relative paths in playlist files.
pub fn from_text(text: &str, name: &str, base: &Path) -> Result<Vec<Parsed>> {
    let t = text.trim_start_matches('\u{feff}').trim();
    if t.is_empty() {
        return Err(anyhow!("there is nothing to import"));
    }
    let stem = Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let ext = Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut out = if t.starts_with('{') || t.starts_with('[') && !t.starts_with("[playlist]") {
        match serde_json::from_str::<Value>(t) {
            Ok(v) => from_json(&v, t, &stem, base)?,
            Err(e) if ext == "json" => return Err(anyhow!("this JSON file is not valid: {e}")),
            Err(_) => vec![from_lines(t)],
        }
    } else if t.starts_with('<') {
        if t.contains("<plist") {
            from_plist(t)?
        } else if t.contains("<trackList") || t.contains("xspf.org") {
            vec![from_xspf(t)]
        } else if let Some(p) = Some(jsonld(t)).filter(|v| !v.is_empty()) {
            p
        } else {
            return Err(anyhow!(
                "this XML file is not a playlist Frost knows (XSPF or Apple Music / iTunes XML)"
            ));
        }
    } else if t.to_ascii_lowercase().starts_with("[playlist]") || ext == "pls" {
        vec![from_playlist_file(
            t,
            Format::Pls,
            base,
            "pls",
            "PLS playlist",
        )?]
    } else if t.starts_with("#EXTM3U") || ext == "m3u" || ext == "m3u8" || looks_like_paths(t) {
        vec![from_playlist_file(
            t,
            Format::M3u,
            base,
            "m3u",
            "M3U playlist",
        )?]
    } else if let Some(p) = from_csv(t) {
        p
    } else {
        vec![from_lines(t)]
    };
    for p in &mut out {
        if p.name.is_empty() {
            p.name = if stem.is_empty() {
                "Imported playlist".into()
            } else {
                stem.clone()
            };
        }
    }
    let why: Vec<String> = out.iter().flat_map(|p| p.warnings.clone()).collect();
    out.retain(|p| !p.tracks.is_empty() || !p.help.is_empty());
    if out.is_empty() && !why.is_empty() {
        return Err(anyhow!("nothing could be imported: {}", why.join("; ")));
    }
    if out.is_empty() {
        return Err(anyhow!(
            "no tracks were found in this {}",
            if name.is_empty() { "text" } else { "file" }
        ));
    }
    Ok(out)
}

fn looks_like_paths(t: &str) -> bool {
    let lines: Vec<&str> = t
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    !lines.is_empty()
        && lines
            .iter()
            .filter(|l| library::is_audio(Path::new(l)))
            .count()
            * 2
            > lines.len()
}

fn from_playlist_file(
    t: &str,
    fmt: Format,
    base: &Path,
    source: &str,
    label: &str,
) -> Result<Parsed> {
    let (name, entries, skipped) = playlist::parse(t, fmt, base)?;
    let mut p = Parsed::new(&name, source, label);
    for e in entries {
        let (mut artist, mut title) = (e.artist, e.title);
        if title.is_empty() && !e.path.is_empty() {
            let stem = Path::new(&e.path)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            (artist, title) = split_artist_title(stem);
        } else if artist.is_empty() {
            (artist, title) = split_artist_title(&title);
        }
        p.tracks.push(ITrack {
            title,
            artist,
            album: e.album,
            dur: e.dur,
            vid: e.vid,
            path: e.path,
            ..Default::default()
        });
    }
    if skipped > 0 {
        p.warnings.push(format!(
            "{skipped} web link{} skipped (radio streams and web addresses can't be added)",
            if skipped == 1 { " was" } else { "s were" }
        ));
    }
    Ok(p)
}

/// One track per line: "Artist - Title", "Title by Artist", "Title<TAB>Artist", YouTube links,
/// with optional numbering and a trailing duration.
pub fn from_lines(t: &str) -> Parsed {
    static NUM: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(\d{1,4}[\.\):\-]?\s+|[-•*·–]\s+)").unwrap());
    static DUR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?:\s+|\t)\(?(\d{1,2}:\d{2}(?::\d{2})?)\)?\s*$").unwrap());
    let mut p = Parsed::new("", "text", "Track list");
    let mut links = 0;
    for raw in t.lines() {
        let mut l = raw.trim().to_string();
        if l.is_empty() || l.starts_with('#') || l.starts_with("//") {
            continue;
        }
        if let Some(vid) = youtube_id(&l) {
            p.tracks.push(ITrack {
                vid,
                ..Default::default()
            });
            continue;
        }
        if l.contains("://") {
            links += 1;
            continue;
        }
        l = NUM.replace(&l, "").to_string();
        let mut dur = 0;
        if let Some(c) = DUR.captures(&l) {
            dur = parse_dur(&c[1], false);
            l = l[..c.get(0).unwrap().start()].trim().to_string();
        }
        let tr = if l.contains('\t') {
            let parts: Vec<&str> = l.split('\t').map(str::trim).collect();
            ITrack {
                title: parts[0].into(),
                artist: parts.get(1).copied().unwrap_or("").into(),
                album: parts.get(2).copied().unwrap_or("").into(),
                dur,
                ..Default::default()
            }
        } else {
            let (mut artist, mut title) = split_artist_title(&l);
            if artist.is_empty() {
                if let Some((t2, a2)) = l.rsplit_once(" by ") {
                    (title, artist) = (t2.trim().into(), a2.trim().into());
                }
            }
            ITrack {
                title,
                artist,
                dur,
                ..Default::default()
            }
        };
        if !tr.title.is_empty() {
            p.tracks.push(tr);
        }
    }
    if links > 0 {
        p.warnings.push(format!(
            "{links} link{} skipped: only YouTube links can be listed line by line (paste a playlist link on its own to import it)",
            if links == 1 { " was" } else { "s were" }
        ));
    }
    p
}

/// RFC 4180-ish: quotes, doubled quotes, delimiters and newlines inside quotes.
fn csv_rows(t: &str, delim: char) -> Vec<Vec<String>> {
    let mut rows = vec![];
    let mut row = vec![];
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = t.chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    field.push('"');
                    chars.next();
                } else {
                    quoted = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' && field.is_empty() {
            quoted = true;
        } else if c == delim {
            row.push(std::mem::take(&mut field));
        } else if c == '\n' || c == '\r' {
            if c == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            if row.iter().any(|f| !f.trim().is_empty()) {
                rows.push(std::mem::take(&mut row));
            } else {
                row.clear();
            }
        } else {
            field.push(c);
        }
    }
    row.push(field);
    if row.iter().any(|f| !f.trim().is_empty()) {
        rows.push(row);
    }
    rows
}

fn col(header: &[String], names: &[&str]) -> Option<usize> {
    names
        .iter()
        .find_map(|n| header.iter().position(|h| h == n))
}

/// CSV or TSV with a header row naming at least a title or a video id column. The header may
/// follow a few lines of preamble (older Google Takeout files do this).
pub fn from_csv(t: &str) -> Option<Vec<Parsed>> {
    let first = t.lines().next()?;
    let delim = ['\t', ',', ';']
        .into_iter()
        .max_by_key(|d| first.matches(*d).count())?;
    let rows = csv_rows(t, delim);
    let norm = |r: &Vec<String>| -> Vec<String> {
        r.iter()
            .map(|h| h.trim().trim_start_matches('\u{feff}').to_lowercase())
            .collect()
    };
    // a video id header wins: Takeout preambles have a "Title" column of their own
    let header_at = |want: &[&str]| {
        rows.iter().take(12).enumerate().find_map(|(i, r)| {
            let h = norm(r);
            col(&h, want).is_some().then_some((i, h))
        })
    };
    let (hi, header) = header_at(&["video id"]).or_else(|| header_at(TITLE_COLS))?;
    if header.len() < 2 && col(&header, &["video id"]).is_none() {
        return None;
    }
    let ti = col(&header, TITLE_COLS);
    let ai = col(
        &header,
        &[
            "artist name(s)",
            "artist name",
            "artist",
            "artists",
            "creator",
            "performer",
            "band",
            "interpret",
        ],
    );
    let ali = col(&header, &["album name", "album", "album title", "release"]);
    let di = col(
        &header,
        &[
            "duration (ms)",
            "track duration (ms)",
            "duration_ms",
            "duration",
            "time",
            "length",
        ],
    );
    let ii = col(&header, &["isrc"]);
    let vi = col(&header, &["video id", "videoid"]);
    let ui = col(&header, &["url", "link", "uri", "track uri"]);
    let li = col(&header, &["location", "path", "file", "filename"]);
    let pi = col(&header, &["playlist name", "playlist"]);
    let ms = di.is_some_and(|i| header[i].contains("ms"));
    let label = if header
        .iter()
        .any(|h| h == "track uri" || h == "spotify id" || h == "spotify - id")
    {
        "Spotify playlist export (CSV)"
    } else if vi.is_some() {
        "YouTube Music export (Google Takeout CSV)"
    } else if delim == '\t'
        && header.iter().any(|h| h == "name")
        && header.iter().any(|h| h == "time")
    {
        "Apple Music / iTunes text export"
    } else if delim == '\t' {
        "Tab-separated list"
    } else {
        "CSV file"
    };
    let mut lists: Vec<Parsed> = vec![];
    for r in &rows[hi + 1..] {
        let get = |i: Option<usize>| i.and_then(|i| r.get(i)).map(|s| s.trim()).unwrap_or("");
        let mut tr = ITrack {
            title: get(ti).into(),
            artist: get(ai).into(),
            album: get(ali).into(),
            dur: parse_dur(get(di), ms),
            isrc: get(ii).to_uppercase(),
            ..Default::default()
        };
        let vid = get(vi);
        if valid_id(vid) {
            tr.vid = vid.into();
        } else if let Some(v) = youtube_id(get(ui)) {
            tr.vid = v;
        }
        let loc = get(li);
        if !loc.is_empty() {
            tr.path = file_uri_to_path(loc);
        }
        if tr.title.is_empty() && tr.vid.is_empty() && tr.isrc.is_empty() {
            continue;
        }
        let pl = get(pi);
        let p = match lists.iter_mut().position(|p| p.name == pl) {
            Some(i) => &mut lists[i],
            None => {
                lists.push(Parsed::new(pl, "csv", label));
                lists.last_mut().unwrap()
            }
        };
        p.tracks.push(tr);
    }
    (!lists.is_empty()).then_some(lists)
}

const TITLE_COLS: &[&str] = &[
    "track name",
    "title",
    "name",
    "song",
    "track",
    "song name",
    "track title",
    "titel",
];

// ------------------------------------------------------------------ JSON

fn key_norm(k: &str) -> String {
    k.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn as_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().to_string(),
        Value::Object(o) => ["name", "title", "text"]
            .iter()
            .find_map(|k| o.get(*k).map(as_text))
            .unwrap_or_default(),
        Value::Array(a) => a
            .iter()
            .map(as_text)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        _ => String::new(),
    }
}

fn find<'a>(o: &'a Map<String, Value>, keys: &[&str]) -> Option<(&'a str, &'a Value)> {
    keys.iter().find_map(|want| {
        o.iter()
            .find(|(k, _)| key_norm(k) == *want)
            .map(|(k, v)| (k.as_str(), v))
    })
}

const J_TITLE: &[&str] = &[
    "title",
    "name",
    "trackname",
    "track",
    "song",
    "songname",
    "tracktitle",
];
const J_ARTIST: &[&str] = &[
    "artist",
    "artists",
    "artistname",
    "artistnames",
    "creator",
    "performer",
    "author",
    "singer",
    "byartist",
    "channel",
];
const J_ALBUM: &[&str] = &["album", "albumname", "albumtitle", "release"];
const J_DUR: &[&str] = &[
    "durationms",
    "duration",
    "tracktimemillis",
    "totaltime",
    "length",
    "lengthseconds",
    "dur",
    "time",
];

fn json_track(o: &Map<String, Value>) -> Option<ITrack> {
    for k in ["track", "song", "item", "recording", "video", "snippet"] {
        if let Some((_, Value::Object(inner))) = find(o, &[k]) {
            if let Some(t) = json_track(inner) {
                return Some(t);
            }
        }
    }
    let title = find(o, J_TITLE)
        .map(|(_, v)| as_text(v))
        .filter(|s| !s.is_empty());
    let vid = find(o, &["videoid", "vid", "youtubeid"])
        .map(|(_, v)| as_text(v))
        .filter(|s| valid_id(s))
        .or_else(|| find(o, &["url", "uri", "link"]).and_then(|(_, v)| youtube_id(&as_text(v))));
    let isrc = find(o, &["isrc"])
        .map(|(_, v)| as_text(v))
        .or_else(|| match find(o, &["externalids"]) {
            Some((_, Value::Object(e))) => e.get("isrc").map(as_text),
            _ => None,
        })
        .unwrap_or_default();
    if title.is_none() && vid.is_none() && isrc.is_empty() {
        return None;
    }
    let artist = find(o, J_ARTIST)
        .map(|(_, v)| as_text(v))
        .unwrap_or_default();
    let dur = find(o, J_DUR)
        .map(|(k, v)| {
            let ms = key_norm(k).contains("ms") || key_norm(k).contains("millis");
            match v {
                Value::Number(n) => parse_dur(&n.to_string(), ms),
                _ => parse_dur(&as_text(v), ms),
            }
        })
        .unwrap_or(0);
    let path = find(o, &["location", "path", "file", "filepath"])
        .map(|(_, v)| as_text(v))
        .filter(|s| s.starts_with("file:") || library::is_audio(Path::new(s)))
        .map(|s| file_uri_to_path(&s))
        .unwrap_or_default();
    Some(ITrack {
        title: title.unwrap_or_default(),
        artist,
        album: find(o, J_ALBUM)
            .map(|(_, v)| as_text(v))
            .unwrap_or_default(),
        dur,
        isrc: isrc.to_uppercase(),
        vid: vid.unwrap_or_default(),
        path,
    })
}

/// An array counts as a track list when most of its objects read as tracks with some second
/// signal (artist, duration, ISRC or video id), so arrays of images or artists don't qualify.
fn track_list(a: &[Value]) -> Option<Vec<ITrack>> {
    let objs: Vec<&Map<String, Value>> = a.iter().filter_map(Value::as_object).collect();
    if objs.is_empty() || objs.len() * 2 < a.len() {
        return None;
    }
    let tracks: Vec<ITrack> = objs.iter().filter_map(|o| json_track(o)).collect();
    let strong = tracks
        .iter()
        .filter(|t| !t.artist.is_empty() || t.dur > 0 || !t.isrc.is_empty() || !t.vid.is_empty())
        .count();
    (tracks.len() * 2 >= objs.len() && strong * 2 >= tracks.len() && !tracks.is_empty())
        .then_some(tracks)
}

fn walk(v: &Value, parent_name: &str, depth: usize, out: &mut Vec<Parsed>) {
    if depth > 8 {
        return;
    }
    match v {
        Value::Array(a) => {
            if let Some(tracks) = track_list(a) {
                let mut p = Parsed::new(parent_name, "json", "JSON file");
                p.tracks = tracks;
                out.push(p);
            } else {
                for x in a {
                    walk(x, parent_name, depth + 1, out);
                }
            }
        }
        Value::Object(o) => {
            let name = find(o, &["name", "title", "playlistname"])
                .map(|(_, v)| as_text(v))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| parent_name.to_string());
            for (_, x) in o {
                walk(x, &name, depth + 1, out);
            }
        }
        _ => {}
    }
}

fn from_json(v: &Value, raw: &str, stem: &str, base: &Path) -> Result<Vec<Parsed>> {
    if v.get("format").and_then(Value::as_str) == Some("frost-playlist") {
        return Ok(vec![from_playlist_file(
            raw,
            Format::Json,
            base,
            "frost",
            "Frost playlist",
        )?]);
    }
    // Spotify "Download your data": Playlist1.json
    if let Some(pls) = v.get("playlists").and_then(Value::as_array) {
        if pls
            .iter()
            .any(|p| p.get("items").is_some_and(Value::is_array))
        {
            let mut out = vec![];
            for pl in pls {
                let mut p = Parsed::new(
                    pl.get("name").and_then(Value::as_str).unwrap_or(""),
                    "spotify-data",
                    "Spotify account data",
                );
                for it in pl
                    .get("items")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if let Some(t) = it.get("track").filter(|t| t.is_object()) {
                        p.tracks.push(ITrack {
                            title: as_text(&t["trackName"]),
                            artist: as_text(&t["artistName"]),
                            album: as_text(&t["albumName"]),
                            ..Default::default()
                        });
                    } else if let Some(e) = it.get("episode").filter(|t| t.is_object()) {
                        let _ = e;
                        p.warnings.push("Podcast episodes were skipped".into());
                    }
                }
                p.warnings.dedup();
                p.tracks.retain(|t| !t.title.is_empty());
                out.push(p);
            }
            return Ok(out);
        }
    }
    let mut out = vec![];
    walk(v, stem, 0, &mut out);
    if out.is_empty() {
        return Err(anyhow!(
            "Frost couldn't find a list of tracks in this JSON. It looks for objects with a title or name plus an artist, duration, ISRC or video id."
        ));
    }
    Ok(out)
}

// ------------------------------------------------------------------ XML

/// Minimal Apple property-list reader: dict, array, key, string, integer, real, true, false,
/// date, data. Enough for Music / iTunes library and playlist exports.
fn plist_value(s: &str, pos: &mut usize) -> Option<Value> {
    loop {
        let i = *pos + s[*pos..].find('<')?;
        let j = i + s[i..].find('>')?;
        let raw = &s[i + 1..j];
        *pos = j + 1;
        if raw.starts_with('?')
            || raw.starts_with('!')
            || raw.starts_with("plist")
            || raw.starts_with('/')
        {
            if raw == "/plist" {
                return None;
            }
            continue;
        }
        let self_closing = raw.ends_with('/');
        let name = raw
            .trim_end_matches('/')
            .split_whitespace()
            .next()
            .unwrap_or("");
        return Some(match name {
            "true" => Value::Bool(true),
            "false" => Value::Bool(false),
            "dict" if self_closing => Value::Object(Map::new()),
            "array" if self_closing => Value::Array(vec![]),
            "dict" => {
                let mut m = Map::new();
                loop {
                    let k0 = *pos + s[*pos..].find('<')?;
                    if s[k0..].starts_with("</dict>") {
                        *pos = k0 + 7;
                        break;
                    }
                    let ks = k0 + s[k0..].find('>')? + 1;
                    let ke = ks + s[ks..].find("</key>")?;
                    let key = xml_unescape(&s[ks..ke]);
                    *pos = ke + 6;
                    let v = plist_value(s, pos)?;
                    m.insert(key, v);
                }
                Value::Object(m)
            }
            "array" => {
                let mut a = vec![];
                loop {
                    let k0 = *pos + s[*pos..].find('<')?;
                    if s[k0..].starts_with("</array>") {
                        *pos = k0 + 8;
                        break;
                    }
                    a.push(plist_value(s, pos)?);
                }
                Value::Array(a)
            }
            _ if self_closing => Value::String(String::new()),
            _ => {
                let close = format!("</{name}>");
                let e = *pos + s[*pos..].find(&close)?;
                let text = xml_unescape(&s[*pos..e]);
                *pos = e + close.len();
                match name {
                    "integer" => text
                        .trim()
                        .parse::<i64>()
                        .map(Value::from)
                        .unwrap_or(Value::Null),
                    "real" => text
                        .trim()
                        .parse::<f64>()
                        .map(Value::from)
                        .unwrap_or(Value::Null),
                    _ => Value::String(text),
                }
            }
        });
    }
}

/// Apple Music / iTunes "Export Playlist…" or "Export Library…" XML.
pub fn from_plist(t: &str) -> Result<Vec<Parsed>> {
    let mut pos = 0;
    let root =
        plist_value(t, &mut pos).ok_or_else(|| anyhow!("this property list could not be read"))?;
    let tracks = root
        .get("Tracks")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("this property list is not a Music or iTunes export (no Tracks)"))?;
    let track = |id: &Value| -> Option<ITrack> {
        let key = match id {
            Value::Number(n) => n.to_string(),
            Value::String(s) => s.clone(),
            _ => return None,
        };
        let o = tracks.get(&key)?;
        let s = |k: &str| o.get(k).map(as_text).unwrap_or_default();
        Some(ITrack {
            title: s("Name"),
            artist: s("Artist"),
            album: s("Album"),
            dur: o.get("Total Time").and_then(Value::as_u64).unwrap_or(0),
            path: o
                .get("Location")
                .and_then(Value::as_str)
                .filter(|l| l.starts_with("file:"))
                .map(file_uri_to_path)
                .unwrap_or_default(),
            ..Default::default()
        })
    };
    let mut out = vec![];
    for pl in root
        .get("Playlists")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let system = pl.get("Master").is_some()
            || pl.get("Distinguished Kind").is_some()
            || pl.get("Folder").and_then(Value::as_bool) == Some(true);
        if system {
            continue;
        }
        let mut p = Parsed::new(
            pl.get("Name").and_then(Value::as_str).unwrap_or(""),
            "apple-xml",
            "Apple Music / iTunes export",
        );
        for it in pl
            .get("Playlist Items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(tr) = it.get("Track ID").and_then(&track) {
                p.tracks.push(tr);
            }
        }
        if !p.tracks.is_empty() {
            out.push(p);
        }
    }
    if out.is_empty() {
        let mut p = Parsed::new("Music library", "apple-xml", "Apple Music / iTunes export");
        let mut ids: Vec<&String> = tracks.keys().collect();
        ids.sort_by_key(|k| k.parse::<u64>().unwrap_or(0));
        for id in ids {
            if let Some(tr) = track(&Value::String(id.clone())) {
                p.tracks.push(tr);
            }
        }
        out.push(p);
    }
    Ok(out)
}

/// XSPF (VLC, Audacious, many web players).
pub fn from_xspf(t: &str) -> Parsed {
    let head = t.split("<trackList").next().unwrap_or("");
    let mut p = Parsed::new(&tag_text(head, "title"), "xspf", "XSPF playlist");
    let mut web = 0;
    for block in t.split("<track>").skip(1).chain(t.split("<track ").skip(1)) {
        let block = block.split("</track>").next().unwrap_or("");
        let loc = tag_text(block, "location");
        let mut tr = ITrack {
            title: tag_text(block, "title"),
            artist: tag_text(block, "creator"),
            album: tag_text(block, "album"),
            dur: tag_text(block, "duration").parse().unwrap_or(0),
            ..Default::default()
        };
        if let Some(v) = youtube_id(&loc) {
            tr.vid = v;
        } else if loc.starts_with("file:")
            || library::is_audio(Path::new(&loc)) && !loc.contains("://")
        {
            tr.path = file_uri_to_path(&loc);
        } else if tr.title.is_empty() && loc.contains("://") {
            web += 1;
            continue;
        }
        if tr.title.is_empty() && !tr.path.is_empty() {
            let stem = Path::new(&tr.path)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            (tr.artist, tr.title) = split_artist_title(stem);
        }
        if !tr.title.is_empty() || !tr.vid.is_empty() || !tr.path.is_empty() {
            p.tracks.push(tr);
        }
    }
    if web > 0 {
        p.warnings.push(format!(
            "{web} web stream{} skipped",
            if web == 1 { " was" } else { "s were" }
        ));
    }
    p
}

/// schema.org MusicPlaylist / MusicAlbum published in a page's JSON-LD.
pub fn jsonld(html: &str) -> Vec<Parsed> {
    static LD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)<script[^>]*application/ld\+json[^>]*>(.*?)</script>"#).unwrap()
    });
    fn visit(v: &Value, out: &mut Vec<Parsed>) {
        match v {
            Value::Array(a) => a.iter().for_each(|x| visit(x, out)),
            Value::Object(o) => {
                let ty = o.get("@type").map(as_text).unwrap_or_default();
                if ty.contains("MusicPlaylist") || ty.contains("MusicAlbum") {
                    let list = match o.get("track") {
                        Some(Value::Array(a)) => a.clone(),
                        Some(Value::Object(il)) => il
                            .get("itemListElement")
                            .and_then(Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .map(|e| e.get("item").cloned().unwrap_or(e.clone()))
                                    .collect()
                            })
                            .unwrap_or_default(),
                        _ => vec![],
                    };
                    let album_artist = o.get("byArtist").map(as_text).unwrap_or_default();
                    let mut p = Parsed::new(
                        &o.get("name").map(as_text).unwrap_or_default(),
                        "web",
                        if ty.contains("Album") {
                            "Album page"
                        } else {
                            "Playlist page"
                        },
                    );
                    p.art = match o.get("image") {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Array(a)) => a
                            .first()
                            .map(|x| x.get("url").map(as_text).unwrap_or(as_text(x)))
                            .unwrap_or_default(),
                        Some(Value::Object(i)) => i.get("url").map(as_text).unwrap_or_default(),
                        _ => String::new(),
                    };
                    for r in list.iter().filter_map(Value::as_object) {
                        let title = r.get("name").map(as_text).unwrap_or_default();
                        if title.is_empty() {
                            continue;
                        }
                        let artist = r
                            .get("byArtist")
                            .map(as_text)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(album_artist.clone());
                        p.tracks.push(ITrack {
                            title,
                            artist,
                            album: r.get("inAlbum").map(as_text).unwrap_or_default(),
                            dur: r
                                .get("duration")
                                .map(|d| parse_dur(&as_text(d), false))
                                .unwrap_or(0),
                            isrc: r.get("isrcCode").map(as_text).unwrap_or_default(),
                            ..Default::default()
                        });
                    }
                    if !p.tracks.is_empty() {
                        out.push(p);
                    }
                } else {
                    o.values().for_each(|x| visit(x, out));
                }
            }
            _ => {}
        }
    }
    let mut out = vec![];
    for c in LD.captures_iter(html) {
        if let Ok(v) = serde_json::from_str::<Value>(c[1].trim()) {
            visit(&v, &mut out);
        }
    }
    out
}

// ------------------------------------------------------------------ links

#[derive(Debug, PartialEq)]
pub enum Link {
    Deezer(String, String),
    DeezerShort,
    Ytdlp(&'static str, &'static str),
    SoundCloud,
    Closed(&'static str, &'static str),
    Other,
}

fn host(url: &str) -> String {
    let h = url
        .split("://")
        .nth(1)
        .unwrap_or("")
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let h = h
        .rsplit('@')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_string();
    h.trim_start_matches("www.")
        .trim_start_matches("m.")
        .to_string()
}

/// Which provider handles a link.
pub fn classify(url: &str) -> Link {
    static DZ: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"/(playlist|album|track|artist)/(\d+)").unwrap());
    let h = host(url);
    let is = |d: &str| h == d || h.ends_with(&format!(".{d}"));
    if is("deezer.com") {
        if let Some(c) = DZ.captures(url) {
            return Link::Deezer(c[1].to_string(), c[2].to_string());
        }
    }
    if h == "link.deezer.com" || h == "deezer.page.link" || h == "dzr.page.link" {
        return Link::DeezerShort;
    }
    if is("youtube.com") || h == "youtu.be" {
        return if h.starts_with("music.") {
            Link::Ytdlp("youtube-music", "YouTube Music")
        } else {
            Link::Ytdlp("youtube", "YouTube")
        };
    }
    if is("bandcamp.com") {
        return Link::Ytdlp("bandcamp", "Bandcamp");
    }
    if is("soundcloud.com") {
        return Link::SoundCloud;
    }
    if is("spotify.com") || h == "spotify.link" {
        return Link::Closed("spotify", "Spotify");
    }
    if is("music.apple.com") || is("itunes.apple.com") {
        return Link::Closed("apple-music", "Apple Music");
    }
    if is("tidal.com") {
        return Link::Closed("tidal", "TIDAL");
    }
    if h.starts_with("music.amazon.") || (h.starts_with("amazon.") && url.contains("/music")) {
        return Link::Closed("amazon", "Amazon Music");
    }
    if is("last.fm") || is("lastfm.com") {
        return Link::Closed("lastfm", "Last.fm");
    }
    for (d, id, label) in [
        ("pandora.com", "pandora", "Pandora"),
        ("napster.com", "napster", "Napster"),
        ("qobuz.com", "qobuz", "Qobuz"),
        ("anghami.com", "anghami", "Anghami"),
        ("boomplay.com", "boomplay", "Boomplay"),
        ("jiosaavn.com", "jiosaavn", "JioSaavn"),
        ("music.yandex.ru", "yandex", "Yandex Music"),
        ("music.yandex.com", "yandex", "Yandex Music"),
    ] {
        if is(d) {
            return Link::Closed(id, label);
        }
    }
    Link::Other
}

/// What to do instead when a service doesn't let other apps read its playlists.
pub fn help_for(id: &str, label: &str) -> String {
    match id {
        "spotify" => "Spotify only shares playlist contents with apps registered on its developer platform, so Frost can't read this link. Two ways in: request your data at spotify.com/account/privacy (the download contains Playlist1.json, which Frost reads), or export the playlist to CSV with a Spotify playlist exporter. Then drop the file here.".into(),
        "apple-music" => "Apple Music has no public way to read a playlist from a link. In the Music app (or iTunes) on a computer, select the playlist and choose File › Library › Export Playlist…, as XML or Unicode Text, then drop the file here.".into(),
        "lastfm" => "Last.fm only shares libraries with a personal API key. Export your loved tracks or scrobbles to CSV with a Last.fm export tool and drop the file here.".into(),
        _ => format!("{label} doesn't offer a public way for other apps to read playlists. Export the playlist to CSV with a playlist transfer service, or select the tracks in {label}, copy their names and paste them here."),
    }
}

const NOT_FOUND_HELP: &str = "Frost couldn't find a track list at this address. Export the playlist from the app as M3U, PLS, XSPF, CSV or JSON and drop the file here, or copy the track names and paste them.";

fn dz_track(t: &Value) -> ITrack {
    ITrack {
        title: as_text(&t["title"]),
        artist: as_text(&t["artist"]["name"]),
        album: as_text(&t["album"]["title"]),
        dur: t["duration"].as_u64().unwrap_or(0) * 1000,
        isrc: as_text(&t["isrc"]),
        ..Default::default()
    }
}

async fn deezer(engine: &Engine, kind: &str, id: &str) -> Result<Parsed> {
    let api = |p: String| async move {
        catalog::get(
            &engine.http,
            &engine.cache,
            &format!("https://api.deezer.com/{p}"),
        )
        .await
    };
    let gone = |e: anyhow::Error| {
        anyhow!("Deezer couldn't open this {kind} ({e}). Private playlists can't be read; make it public or export it.")
    };
    match kind {
        "playlist" => {
            let v = api(format!("playlist/{id}")).await.map_err(gone)?;
            let mut p = Parsed::new(&as_text(&v["title"]), "deezer", "Deezer playlist");
            p.art = as_text(&v["picture_xl"]);
            let total = v["nb_tracks"].as_u64().unwrap_or(0) as usize;
            let mut index = 0;
            while index < total.min(2000) {
                let page = api(format!("playlist/{id}/tracks?index={index}&limit=100")).await?;
                let rows = page["data"].as_array().cloned().unwrap_or_default();
                if rows.is_empty() {
                    break;
                }
                index += rows.len();
                p.tracks.extend(rows.iter().map(dz_track));
            }
            if total > 2000 {
                p.warnings
                    .push(format!("Only the first 2000 of {total} tracks were read"));
            }
            Ok(p)
        }
        "album" => {
            let v = api(format!("album/{id}")).await.map_err(gone)?;
            let mut p = Parsed::new(&as_text(&v["title"]), "deezer", "Deezer album");
            p.art = as_text(&v["cover_xl"]);
            let rows = api(format!("album/{id}/tracks?limit=500")).await?;
            for t in rows["data"].as_array().into_iter().flatten() {
                let mut tr = dz_track(t);
                if tr.album.is_empty() {
                    tr.album = p.name.clone();
                }
                p.tracks.push(tr);
            }
            Ok(p)
        }
        "artist" => {
            let v = api(format!("artist/{id}")).await.map_err(gone)?;
            let mut p = Parsed::new(
                &format!("{}: top tracks", as_text(&v["name"])),
                "deezer",
                "Deezer artist",
            );
            p.art = as_text(&v["picture_xl"]);
            let rows = api(format!("artist/{id}/top?limit=50")).await?;
            p.tracks = rows["data"]
                .as_array()
                .into_iter()
                .flatten()
                .map(dz_track)
                .collect();
            Ok(p)
        }
        _ => {
            let v = api(format!("track/{id}")).await.map_err(gone)?;
            let mut p = Parsed::new(&as_text(&v["title"]), "deezer", "Deezer track");
            p.art = as_text(&v["album"]["cover_xl"]);
            p.tracks.push(dz_track(&v));
            Ok(p)
        }
    }
}

fn ytdlp_flat(r: &Resolver, url: &str, source: &str, label: &str) -> Result<Parsed> {
    let out = r.ytdlp(&[
        "-J",
        "--flat-playlist",
        "--no-warnings",
        "--playlist-end",
        "1000",
        "--socket-timeout",
        "15",
        "--",
        url,
    ])?;
    let v: Value = serde_json::from_str(&out)?;
    let entries = v["entries"].as_array().cloned();
    let one = |e: &Value| -> ITrack {
        let raw = as_text(&e["title"]);
        let channel = as_text(if e["channel"].is_null() {
            &e["uploader"]
        } else {
            &e["channel"]
        });
        let channel = channel.trim_end_matches(" - Topic").to_string();
        let (a, t) = split_artist_title(&raw);
        let id = as_text(&e["id"]);
        ITrack {
            title: t,
            artist: if a.is_empty() { channel } else { a },
            dur: e["duration"]
                .as_f64()
                .map(|d| (d * 1000.0) as u64)
                .unwrap_or(0),
            vid: if source.starts_with("youtube") && valid_id(&id) {
                id
            } else {
                String::new()
            },
            ..Default::default()
        }
    };
    let mut p = Parsed::new(
        &as_text(&v["title"]),
        source,
        &format!(
            "{label} {}",
            if entries.is_some() {
                "playlist"
            } else {
                "video"
            }
        ),
    );
    p.art = v["thumbnails"]
        .as_array()
        .and_then(|a| a.last())
        .map(|t| as_text(&t["url"]))
        .unwrap_or_default();
    match entries {
        Some(list) => {
            p.tracks = list
                .iter()
                .map(one)
                .filter(|t| !t.title.is_empty() || !t.vid.is_empty())
                .collect()
        }
        None => p.tracks.push(one(&v)),
    }
    if source == "youtube" || source == "youtube-music" {
        let hidden = p
            .tracks
            .iter()
            .filter(|t| t.title.starts_with('[') && t.title.ends_with(']'))
            .count();
        p.tracks
            .retain(|t| !(t.title.starts_with('[') && t.title.ends_with(']')));
        if hidden > 0 {
            p.warnings.push(format!(
                "{hidden} private or deleted video{} skipped",
                if hidden == 1 { " was" } else { "s were" }
            ));
        }
    }
    Ok(p)
}

fn soundcloud(r: &Resolver, url: &str) -> Result<Parsed> {
    let out = r.ytdlp(&[
        "--skip-download",
        "--no-warnings",
        "--ignore-errors",
        "--playlist-end",
        "200",
        "--socket-timeout",
        "15",
        "--print",
        "%(playlist_title)s\t%(duration)s\t%(uploader)s\t%(title)s",
        "--",
        url,
    ])?;
    let mut p = Parsed::new("", "soundcloud", "SoundCloud");
    for line in out.lines() {
        let f: Vec<&str> = line.splitn(4, '\t').collect();
        if f.len() < 4 {
            continue;
        }
        if p.name.is_empty() && f[0] != "NA" {
            p.name = f[0].to_string();
        }
        let (a, t) = split_artist_title(f[3]);
        p.tracks.push(ITrack {
            title: t,
            artist: if a.is_empty() { f[2].to_string() } else { a },
            dur: f[1]
                .parse::<f64>()
                .map(|d| (d * 1000.0) as u64)
                .unwrap_or(0),
            ..Default::default()
        });
    }
    p.label = if p.tracks.len() > 1 {
        "SoundCloud playlist".into()
    } else {
        "SoundCloud track".into()
    };
    if p.tracks.len() >= 200 {
        p.warnings
            .push("Only the first 200 tracks were read".into());
    }
    Ok(p)
}

async fn web_page(engine: &Engine, url: &str) -> Result<Vec<Parsed>> {
    let resp = engine
        .http
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?;
    if resp.content_length().unwrap_or(0) > 8 << 20 {
        return Err(anyhow!("that file is too large to import from a link"));
    }
    let ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let body = resp.bytes().await?;
    if body.len() > 8 << 20 {
        return Err(anyhow!("that file is too large to import from a link"));
    }
    let text = decode(&body);
    let name = url
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string();
    if ctype.contains("html")
        || text
            .trim_start()
            .to_ascii_lowercase()
            .starts_with("<!doctype html")
    {
        let found = jsonld(&text);
        if !found.is_empty() {
            return Ok(found);
        }
        let title =
            Regex::new(r#"(?is)<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)"#)
                .unwrap()
                .captures(&text)
                .map(|c| xml_unescape(&c[1]))
                .unwrap_or_default();
        let mut p = Parsed::new(&title, "web", "Web page");
        p.help = NOT_FOUND_HELP.into();
        return Ok(vec![p]);
    }
    from_text(&text, &pct_decode(&name), Path::new("."))
}

/// Reads a pasted link.
pub async fn from_url(engine: &Engine, url: &str) -> Result<Vec<Parsed>> {
    let mut url = url.trim().to_string();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(anyhow!("paste a full link that starts with https://"));
    }
    if url.chars().any(char::is_whitespace) {
        return Err(anyhow!("a link can't contain spaces"));
    }
    if classify(&url) == Link::DeezerShort {
        let r = engine
            .http
            .get(&url)
            .timeout(Duration::from_secs(15))
            .send()
            .await?;
        url = r.url().to_string();
    }
    match classify(&url) {
        Link::Deezer(kind, id) => Ok(vec![deezer(engine, &kind, &id).await?]),
        Link::DeezerShort => Err(anyhow!(
            "this Deezer short link didn't lead to a playlist, album or track"
        )),
        Link::Ytdlp(source, label) => {
            let e = engine.resolver.clone();
            if !e.available() {
                return Err(anyhow!(
                    "{label} links need the built-in yt-dlp engine, which was not found"
                ));
            }
            let u = url.clone();
            tokio::task::spawn_blocking(move || ytdlp_flat(&e, &u, source, label).map(|p| vec![p]))
                .await?
        }
        Link::SoundCloud => {
            let e = engine.resolver.clone();
            if !e.available() {
                return Err(anyhow!(
                    "SoundCloud links need the built-in yt-dlp engine, which was not found"
                ));
            }
            let u = url.clone();
            tokio::task::spawn_blocking(move || soundcloud(&e, &u).map(|p| vec![p])).await?
        }
        Link::Closed(id, label) => {
            let mut p = Parsed::new("", id, label);
            if id == "spotify" {
                let o = format!(
                    "https://open.spotify.com/oembed?url={}",
                    url.replace('&', "%26")
                );
                if let Ok(r) = engine
                    .http
                    .get(&o)
                    .timeout(Duration::from_secs(10))
                    .send()
                    .await
                {
                    if let Ok(v) = r.json::<Value>().await {
                        p.name = as_text(&v["title"]);
                        p.art = as_text(&v["thumbnail_url"]);
                    }
                }
            }
            p.help = help_for(id, label);
            Ok(vec![p])
        }
        Link::Other => web_page(engine, &url).await,
    }
}

// ------------------------------------------------------------------ matching

#[derive(Debug, Clone, Serialize)]
pub struct Cand {
    pub track: Track,
    pub score: f32,
    /// the judge's reason: why it fits, or which version or artist it is instead
    pub why: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Match {
    /// "local": a library row; "stream": a streamable catalogue entry; "none"
    pub status: String,
    pub confidence: f32,
    pub lib_id: Option<i64>,
    pub track: Option<Track>,
    pub candidates: Vec<Cand>,
    pub note: String,
    /// the wanted track after ISRC lookup filled any gaps
    pub want: ITrack,
}

fn best_local(want: &ITrack, rows: &[LibTrack]) -> Option<(i64, f32, bool)> {
    rows.iter()
        .map(|r| {
            (
                r.id,
                score(want, &r.title, &r.artist, r.dur),
                r.kind == "yt",
            )
        })
        .max_by(|a, b| a.1.total_cmp(&b.1))
}

/// Matches one wanted track: a file it names, a video id it names, then the library, then the
/// streaming catalogue. Never substitutes: below `MAYBE` the result is "none" with candidates.
pub async fn match_one(
    engine: &Engine,
    lib: &Library,
    rows: &[LibTrack],
    mut want: ITrack,
) -> Match {
    let mut m = Match {
        status: "none".into(),
        ..Default::default()
    };
    if !want.path.is_empty() {
        let p = Path::new(&want.path);
        if p.is_file() && library::is_audio(p) {
            let hint = Hint {
                title: want.title.clone(),
                artist: want.artist.clone(),
                album: want.album.clone(),
            };
            if let Ok((t, _)) = lib.import_file(p, Some(&hint), "local", true) {
                m.status = "local".into();
                m.confidence = 1.0;
                m.lib_id = Some(t.id);
                m.note = "file".into();
                m.want = want;
                return m;
            }
        }
        m.note = "The file is missing, so Frost matched by name".into();
    }
    if valid_id(&want.vid) {
        m.status = "stream".into();
        m.confidence = 1.0;
        m.track = Some(Track {
            vid: want.vid.clone(),
            title: if want.title.is_empty() {
                want.vid.clone()
            } else {
                want.title.clone()
            },
            artist: want.artist.clone(),
            dur: want.dur,
            thumb: format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", want.vid),
        });
        m.note = "video id".into();
        m.want = want;
        return m;
    }
    if !want.isrc.is_empty() && (want.title.is_empty() || want.artist.is_empty() || want.dur == 0) {
        let isrc: String = want
            .isrc
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .collect();
        if let Ok(v) = catalog::get(
            &engine.http,
            &engine.cache,
            &format!("https://api.deezer.com/track/isrc:{isrc}"),
        )
        .await
        {
            let d = dz_track(&v);
            if want.title.is_empty() {
                want.title = d.title;
            }
            if want.artist.is_empty() {
                want.artist = d.artist;
            }
            if want.album.is_empty() {
                want.album = d.album;
            }
            if want.dur == 0 {
                want.dur = d.dur;
            }
            m.note = "Filled in from the ISRC".into();
        }
    }
    if want.title.is_empty() && !want.path.is_empty() {
        let stem = Path::new(&want.path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        (want.artist, want.title) = split_artist_title(&stem);
    }
    if want.title.is_empty() {
        m.note = "No title to search for".into();
        m.want = want;
        return m;
    }
    let local = best_local(&want, rows);
    if let Some((id, s, _)) = local.filter(|l| l.1 >= 0.85) {
        m.status = "local".into();
        m.confidence = s;
        m.lib_id = Some(id);
        m.want = want;
        return m;
    }
    let q = format!("{} {}", want.artist, clean_title(&want.title));
    match engine.search_tracks(q.trim()).await {
        Ok(found) => {
            let mut c: Vec<Cand> = found
                .into_iter()
                .filter(|t| t.is_real())
                .map(|t| {
                    // the same judge as playback replacements: another version (live, cover,
                    // remix…), another artist or another length is never picked
                    let j = crate::matching::judge(&want, &t);
                    let score = if j.accepted {
                        j.confidence as f32 / 100.0
                    } else {
                        score(&want, &t.title, &t.artist, t.dur).min(MAYBE - 0.05)
                    };
                    Cand {
                        score,
                        track: t,
                        why: j.why,
                    }
                })
                .collect();
            c.sort_by(|a, b| b.score.total_cmp(&a.score));
            c.truncate(6);
            m.candidates = c;
        }
        Err(e) => m.note = format!("Search failed: {e}"),
    }
    let remote = m.candidates.first().map(|c| c.score).unwrap_or(0.0);
    match local {
        Some((id, s, _)) if s >= 0.7 && s >= remote => {
            m.status = "local".into();
            m.confidence = s;
            m.lib_id = Some(id);
        }
        _ if remote >= MAYBE => {
            m.status = "stream".into();
            m.confidence = remote;
            m.track = Some(m.candidates[0].track.clone());
            m.note = m.candidates[0].why.clone();
        }
        _ => {
            if let Some(c) = m.candidates.first() {
                m.note = format!(
                    "Closest result was “{}” by {} ({}%): {}",
                    c.track.title,
                    c.track.artist,
                    (c.score * 100.0).round(),
                    c.why
                );
            } else if m.note.is_empty() {
                m.note = "No results for this title and artist".into();
            }
        }
    }
    m.want = want;
    m
}

/// Running counts while matching, for the progress screen.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
pub struct Tally {
    pub done: usize,
    pub total: usize,
    /// confident matches
    pub sure: usize,
    /// matched, but worth a look
    pub check: usize,
    /// nothing close enough was found
    pub none: usize,
    /// the search failed (network, rate limit) or was stopped: worth a retry
    pub failed: usize,
}
impl Tally {
    pub fn add(&mut self, m: &Match) {
        self.done += 1;
        if m.status == "none" {
            if m.note.starts_with("Search failed") || m.note.starts_with("Cancel") {
                self.failed += 1;
            } else {
                self.none += 1;
            }
        } else if m.confidence >= SURE {
            self.sure += 1;
        } else {
            self.check += 1;
        }
    }
}

/// Matches tracks four at a time, reporting progress; order is preserved. Setting `cancel`
/// stops further searches (already finished matches are kept).
pub async fn match_all(
    engine: Arc<Engine>,
    lib: Arc<Library>,
    tracks: Vec<ITrack>,
    cancel: Arc<AtomicBool>,
    progress: Arc<dyn Fn(&Tally) + Send + Sync>,
) -> Vec<Match> {
    let rows = Arc::new(lib.all().unwrap_or_default());
    let n = tracks.len();
    let sem = Arc::new(tokio::sync::Semaphore::new(4));
    let mut set = tokio::task::JoinSet::new();
    for (i, t) in tracks.into_iter().enumerate() {
        let (engine, lib, rows, sem, cancel) = (
            engine.clone(),
            lib.clone(),
            rows.clone(),
            sem.clone(),
            cancel.clone(),
        );
        set.spawn(async move {
            let _slot = sem.acquire_owned().await;
            if cancel.load(Ordering::Relaxed) {
                return (
                    i,
                    Match {
                        status: "none".into(),
                        note: "Canceled".into(),
                        want: t,
                        ..Default::default()
                    },
                );
            }
            (i, match_one(&engine, &lib, &rows, t).await)
        });
    }
    let mut out = vec![Match::default(); n];
    let mut tally = Tally {
        total: n,
        ..Default::default()
    };
    while let Some(r) = set.join_next().await {
        match r {
            Ok((i, m)) => {
                tally.add(&m);
                out[i] = m;
            }
            Err(_) => tally.done += 1,
        }
        progress(&tally);
    }
    // a task that died leaves its slot "none" with a reason rather than an empty row
    for m in out.iter_mut().filter(|m| m.status.is_empty()) {
        m.status = "none".into();
        m.note = "Search failed: the matcher stopped on this song".into();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(title: &str, artist: &str, dur: u64) -> ITrack {
        ITrack {
            title: title.into(),
            artist: artist.into(),
            dur,
            ..Default::default()
        }
    }

    #[test]
    fn titles_lose_video_noise() {
        assert_eq!(
            clean_title("Blinding Lights (Official Video)"),
            "Blinding Lights"
        );
        assert_eq!(
            clean_title("Here Comes the Sun - Remastered 2009"),
            "Here Comes the Sun"
        );
        assert_eq!(clean_title("Stay feat. Justin Bieber"), "Stay");
        assert_eq!(clean_title("Song [HD] (Lyrics)"), "Song");
        assert_eq!(clean_title("Song (Radio Edit)"), "Song (Radio Edit)");
    }

    #[test]
    fn the_right_upload_outscores_covers_and_live_takes() {
        let want = w("Blinding Lights", "The Weeknd", 200_000);
        let good = score(
            &want,
            "The Weeknd - Blinding Lights (Official Video)",
            "TheWeekndVEVO",
            201_000,
        );
        let topic = score(&want, "Blinding Lights", "The Weeknd", 200_000);
        let cover = score(
            &want,
            "Blinding Lights (Piano Cover)",
            "Some Pianist",
            190_000,
        );
        let live = score(
            &want,
            "The Weeknd - Blinding Lights (Live)",
            "The Weeknd",
            260_000,
        );
        let other = score(&want, "Save Your Tears", "The Weeknd", 215_000);
        assert!(topic >= SURE, "topic {topic}");
        assert!(good >= SURE, "good {good}");
        assert!(cover < good && cover < SURE, "cover {cover}");
        assert!(live < good, "live {live}");
        assert!(other < MAYBE, "other {other}");
    }

    #[test]
    fn a_different_artist_is_never_a_usable_match() {
        let want = w("Hello", "Adele", 295_000);
        assert!(score(&want, "Hello", "Lionel Richie", 295_000) < MAYBE);
        assert!(score(&want, "Adele - Hello", "AdeleVEVO", 367_000) >= MAYBE);
        assert!(score(&want, "Hello", "Adele", 295_000) >= SURE);
    }

    #[test]
    fn featured_artists_and_ampersands_still_match() {
        let want = w("Dracula", "Tame Impala, JENNIE", 209_000);
        assert!(score(&want, "Dracula (feat. JENNIE)", "Tame Impala", 209_000) >= SURE);
        // listing only the main artist is fine too
        assert!(score(&want, "Dracula", "Tame Impala", 209_000) >= SURE);
        let rr = w("Rock & Roll", "Led Zeppelin", 0);
        assert!(score(&rr, "Rock and Roll (Remaster)", "Led Zeppelin", 0) >= SURE);
    }

    #[test]
    fn versions_nobody_asked_for_are_flagged_not_trusted() {
        let want = w("Midnight City", "M83", 243_000);
        let remix = score(&want, "Midnight City (Eric Prydz Remix)", "M83", 243_000);
        assert!(remix < SURE, "remix {remix}");
        let asked = w("Midnight City (Eric Prydz Remix)", "M83", 0);
        assert!(score(&asked, "Midnight City (Eric Prydz Remix)", "M83", 0) >= SURE);
        assert!(score(&asked, "Midnight City", "M83", 0) < SURE);
    }

    #[test]
    fn accents_and_case_do_not_matter() {
        let want = w("Déjà Vu", "Beyoncé", 0);
        assert!(score(&want, "deja vu", "beyonce", 0) > 0.95);
    }

    #[test]
    fn durations_parse_in_every_shape() {
        assert_eq!(parse_dur("3:45", false), 225_000);
        assert_eq!(parse_dur("1:02:03", false), 3_723_000);
        assert_eq!(parse_dur("PT3M45S", false), 225_000);
        assert_eq!(parse_dur("225", false), 225_000);
        assert_eq!(parse_dur("225000", false), 225_000);
        assert_eq!(parse_dur("2500", true), 2500);
        assert_eq!(parse_dur("", false), 0);
    }

    #[test]
    fn pasted_lists_read_every_common_shape() {
        let p = from_lines("1. Daft Punk - One More Time 5:20\n2) Clocks by Coldplay\nTitle Only\nSong\tArtist\tAlbum\nhttps://youtu.be/dQw4w9WgXcQ\nhttps://example.com/x\n# comment\n");
        let t = &p.tracks;
        assert_eq!(t.len(), 5);
        assert_eq!(
            (t[0].artist.as_str(), t[0].title.as_str(), t[0].dur),
            ("Daft Punk", "One More Time", 320_000)
        );
        assert_eq!(
            (t[1].artist.as_str(), t[1].title.as_str()),
            ("Coldplay", "Clocks")
        );
        assert_eq!(
            (t[2].artist.as_str(), t[2].title.as_str()),
            ("", "Title Only")
        );
        assert_eq!(
            (
                t[3].title.as_str(),
                t[3].artist.as_str(),
                t[3].album.as_str()
            ),
            ("Song", "Artist", "Album")
        );
        assert_eq!(t[4].vid, "dQw4w9WgXcQ");
        assert_eq!(p.warnings.len(), 1);
    }

    #[test]
    fn tally_buckets() {
        let m = |status: &str, confidence: f32, note: &str| Match {
            status: status.into(),
            confidence,
            note: note.into(),
            ..Default::default()
        };
        let mut t = Tally::default();
        for x in [
            m("local", 1.0, ""),
            m("stream", 0.6, ""),
            m("none", 0.0, "No results for this title and artist"),
            m("none", 0.0, "Search failed: timeout"),
            m("none", 0.0, "Canceled"),
        ] {
            t.add(&x);
        }
        assert_eq!((t.done, t.sure, t.check, t.none, t.failed), (5, 1, 1, 1, 2));
    }

    /// Transfer-service CSVs (column names as such services commonly write them; not checked against
    /// a real export file): order, duplicates, Unicode, ISRC and the playlist column survive.
    #[test]
    fn transfer_service_csvs() {
        let a = "title,artist,album,isrc\nTeardrop,Massive Attack,Mezzanine,GBAAA9800157\nSjálfsmynd,Sigur Rós,(),\nTeardrop,Massive Attack,Mezzanine,GBAAA9800157\n";
        let p = &from_csv(a).unwrap()[0];
        assert_eq!(
            p.tracks
                .iter()
                .map(|t| t.title.as_str())
                .collect::<Vec<_>>(),
            ["Teardrop", "Sjálfsmynd", "Teardrop"]
        );
        assert_eq!(p.tracks[1].artist, "Sigur Rós");
        assert_eq!(p.tracks[0].isrc, "GBAAA9800157");
        let b = "Track name,Artist name,Album,Playlist name,Type,ISRC\n夜に駆ける,YOASOBI,THE BOOK,Mix,Playlist,JPU901900241\nOne,U2,Achtung Baby,Mix,Playlist,\n";
        let v = from_csv(b).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].name, "Mix");
        assert_eq!(v[0].tracks[0].title, "夜に駆ける");
        assert_eq!(v[0].tracks[1].album, "Achtung Baby");
    }

    #[test]
    fn spotify_style_csv_with_quotes_and_ms() {
        let csv = "\"Track URI\",\"Track Name\",\"Artist Name(s)\",\"Album Name\",\"Track Duration (ms)\",\"ISRC\"\n\"spotify:track:1\",\"Hello, World\",\"A, B\",\"Al \"\"X\"\"\",\"200000\",\"usabc1234567\"\n";
        let p = from_text(csv, "list.csv", Path::new(".")).unwrap();
        assert_eq!(p[0].label, "Spotify playlist export (CSV)");
        let t = &p[0].tracks[0];
        assert_eq!(
            (
                t.title.as_str(),
                t.artist.as_str(),
                t.album.as_str(),
                t.dur,
                t.isrc.as_str()
            ),
            ("Hello, World", "A, B", "Al \"X\"", 200_000, "USABC1234567")
        );
        assert_eq!(p[0].name, "list");
    }

    #[test]
    fn csv_with_a_playlist_column_becomes_several_playlists() {
        let csv = "Track name,Artist name,Album,Playlist name\nA,X,,Road\nB,Y,,Gym\nC,Z,,Road\n";
        let p = from_text(csv, "", Path::new(".")).unwrap();
        assert_eq!(p.len(), 2);
        assert_eq!((p[0].name.as_str(), p[0].tracks.len()), ("Road", 2));
    }

    #[test]
    fn takeout_csv_after_a_preamble() {
        let csv = "Playlist Id,Channel Id,Title\nPL1,UC1,My list\n\nVideo Id,Time Added\ndQw4w9WgXcQ,2020-01-01\n";
        let p = from_text(csv, "My list.csv", Path::new(".")).unwrap();
        assert_eq!(p[0].tracks[0].vid, "dQw4w9WgXcQ");
    }

    #[test]
    fn apple_music_text_export_in_utf16() {
        let txt = "Name\tArtist\tComposer\tAlbum\tGrouping\tTime\nSong A\tBand\t\tRecord\t\t245\n";
        let mut bytes = vec![0xFF, 0xFE];
        for u in txt.encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        let text = decode(&bytes);
        let p = from_text(&text, "Road Trip.txt", Path::new(".")).unwrap();
        assert_eq!(p[0].label, "Apple Music / iTunes text export");
        let t = &p[0].tracks[0];
        assert_eq!(
            (t.title.as_str(), t.artist.as_str(), t.album.as_str(), t.dur),
            ("Song A", "Band", "Record", 245_000)
        );
    }

    #[test]
    fn apple_music_xml_export() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Major Version</key><integer>1</integer>
<key>Tracks</key><dict>
 <key>101</key><dict><key>Track ID</key><integer>101</integer><key>Name</key><string>Tom &amp; Jerry</string><key>Artist</key><string>Band</string><key>Album</key><string>LP</string><key>Total Time</key><integer>183000</integer><key>Location</key><string>file:///C:/Users/me/Music/Tom%20Jerry.mp3</string><key>Compilation</key><true/></dict>
 <key>102</key><dict><key>Track ID</key><integer>102</integer><key>Name</key><string>Second</string><key>Artist</key><string>Other</string></dict>
</dict>
<key>Playlists</key><array>
 <dict><key>Name</key><string>Library</string><key>Master</key><true/><key>Playlist Items</key><array><dict><key>Track ID</key><integer>101</integer></dict></array></dict>
 <dict><key>Name</key><string>Road Trip</string><key>Playlist Items</key><array><dict><key>Track ID</key><integer>102</integer></dict><dict><key>Track ID</key><integer>101</integer></dict></array></dict>
</array></dict></plist>"#;
        let p = from_text(xml, "Road Trip.xml", Path::new(".")).unwrap();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].name, "Road Trip");
        assert_eq!(p[0].tracks[0].title, "Second");
        let t = &p[0].tracks[1];
        assert_eq!(
            (t.title.as_str(), t.dur, t.path.as_str()),
            ("Tom & Jerry", 183_000, "C:/Users/me/Music/Tom Jerry.mp3")
        );
    }

    #[test]
    fn xspf_reads_titles_and_locations() {
        let x = r#"<?xml version="1.0"?><playlist version="1" xmlns="http://xspf.org/ns/0/"><title>Mix</title><trackList>
<track><location>file:///D:/m/a.flac</location><title>A</title><creator>X</creator><duration>61000</duration></track>
<track><location>https://www.youtube.com/watch?v=dQw4w9WgXcQ</location></track>
<track><location>http://radio.example/stream</location></track></trackList></playlist>"#;
        let p = from_text(x, "", Path::new(".")).unwrap();
        assert_eq!(p[0].name, "Mix");
        assert_eq!(p[0].tracks.len(), 2);
        assert_eq!(p[0].tracks[0].path, "D:/m/a.flac");
        assert_eq!(p[0].tracks[1].vid, "dQw4w9WgXcQ");
        assert_eq!(p[0].warnings.len(), 1);
    }

    #[test]
    fn spotify_account_data() {
        let j = r#"{"playlists":[{"name":"Chill","lastModifiedDate":"2024-01-01","items":[{"track":{"trackName":"T1","artistName":"A1","albumName":"B1","trackUri":"spotify:track:x"},"episode":null},{"track":null,"episode":{"episodeName":"E"}}]}]}"#;
        let p = from_text(j, "Playlist1.json", Path::new(".")).unwrap();
        assert_eq!(p[0].label, "Spotify account data");
        assert_eq!(p[0].name, "Chill");
        assert_eq!(p[0].tracks.len(), 1);
        assert_eq!(p[0].tracks[0].artist, "A1");
        assert_eq!(
            p[0].warnings,
            vec!["Podcast episodes were skipped".to_string()]
        );
    }

    #[test]
    fn unknown_json_shapes_are_found_by_their_fields() {
        // a Web-API-like dump: nested track objects, artist arrays, ms durations, ISRCs
        let j = r#"{"name":"Faves","owner":{"name":"me"},"images":[{"url":"x","height":640}],
          "tracks":{"items":[{"added_at":"x","track":{"name":"Song","artists":[{"name":"A"},{"name":"B"}],"album":{"name":"LP"},"duration_ms":180000,"external_ids":{"isrc":"gbabc"}}}]}}"#;
        let p = from_text(j, "dump.json", Path::new(".")).unwrap();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].name, "Faves");
        let t = &p[0].tracks[0];
        assert_eq!(
            (
                t.title.as_str(),
                t.artist.as_str(),
                t.album.as_str(),
                t.dur,
                t.isrc.as_str()
            ),
            ("Song", "A, B", "LP", 180_000, "GBABC")
        );
        // a bare array from some other player
        let j2 = r#"[{"songName":"X","singer":"Y","length":"3:00"},{"songName":"Z","singer":"W","length":"2:00"}]"#;
        let p2 = from_text(j2, "export.json", Path::new(".")).unwrap();
        assert_eq!(p2[0].tracks.len(), 2);
        assert_eq!(p2[0].tracks[0].dur, 180_000);
        assert_eq!(p2[0].name, "export");
        // JSON without tracks is refused with an explanation
        assert!(from_text(r#"{"a":[{"b":1}]}"#, "x.json", Path::new(".")).is_err());
    }

    #[test]
    fn m3u_entries_without_titles_get_one_from_the_file_name() {
        let p = from_text(
            "D:/m/Band - Tune.mp3\nD:/m/other.flac\n",
            "x.m3u",
            Path::new("."),
        )
        .unwrap();
        assert_eq!(
            (
                p[0].tracks[0].artist.as_str(),
                p[0].tracks[0].title.as_str()
            ),
            ("Band", "Tune")
        );
        assert_eq!(p[0].tracks[1].title, "other");
    }

    #[test]
    fn json_ld_on_any_page() {
        let html = r#"<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"MusicPlaylist","name":"Web mix","image":"https://x/i.jpg","track":[{"@type":"MusicRecording","name":"One","byArtist":{"@type":"MusicGroup","name":"G"},"duration":"PT4M1S"}]}</script></head></html>"#;
        let p = jsonld(html);
        assert_eq!(p[0].name, "Web mix");
        assert_eq!(p[0].art, "https://x/i.jpg");
        assert_eq!(
            (p[0].tracks[0].artist.as_str(), p[0].tracks[0].dur),
            ("G", 241_000)
        );
    }

    #[test]
    fn links_go_to_the_right_provider() {
        assert_eq!(
            classify("https://www.deezer.com/en/playlist/3155776842"),
            Link::Deezer("playlist".into(), "3155776842".into())
        );
        assert_eq!(
            classify("https://deezer.com/album/302127?utm=1"),
            Link::Deezer("album".into(), "302127".into())
        );
        assert_eq!(classify("https://link.deezer.com/s/abc"), Link::DeezerShort);
        assert_eq!(
            classify("https://music.youtube.com/playlist?list=PL1"),
            Link::Ytdlp("youtube-music", "YouTube Music")
        );
        assert_eq!(
            classify("https://youtu.be/dQw4w9WgXcQ"),
            Link::Ytdlp("youtube", "YouTube")
        );
        assert_eq!(
            classify("https://x.bandcamp.com/album/y"),
            Link::Ytdlp("bandcamp", "Bandcamp")
        );
        assert_eq!(
            classify("https://soundcloud.com/a/sets/b"),
            Link::SoundCloud
        );
        assert_eq!(
            classify("https://open.spotify.com/playlist/37i9"),
            Link::Closed("spotify", "Spotify")
        );
        assert_eq!(
            classify("https://music.apple.com/us/playlist/x/pl.1"),
            Link::Closed("apple-music", "Apple Music")
        );
        assert_eq!(
            classify("https://listen.tidal.com/playlist/1"),
            Link::Closed("tidal", "TIDAL")
        );
        assert_eq!(
            classify("https://music.amazon.com/playlists/B0"),
            Link::Closed("amazon", "Amazon Music")
        );
        assert_eq!(
            classify("https://evil.com/?u=deezer.com/playlist/1"),
            Link::Other
        );
        assert_eq!(
            classify("https://deezer.com.evil.com/playlist/1"),
            Link::Other
        );
    }

    #[test]
    fn utf16_without_bom_is_detected() {
        let mut b = vec![];
        for u in "Name\tArtist\n".encode_utf16() {
            b.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(decode(&b), "Name\tArtist\n");
    }

    #[test]
    fn empty_and_junk_input_is_refused() {
        assert!(from_text("   ", "", Path::new(".")).is_err());
        assert!(from_text("<html><body>hi</body></html>", "", Path::new(".")).is_err());
    }
}
