//! Is this upload the song we want? Builds on the importer's score (title, artist, duration) and
//! adds what a replacement needs: hard rejections with a reason (another version, another artist,
//! another length), a preference for the original recording from an official source, and a
//! confidence the caller can store and show.

use crate::import::{clean_title, score, words, ITrack};
use crate::model::Track;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Lowest confidence (0..100) a replacement may have.
pub const ACCEPT: u8 = 62;

/// Versions that are a different recording: only used when the wanted title names them too.
const VERSIONS: [(&str, &str); 22] = [
    ("live", "a live performance"),
    ("concert", "a live performance"),
    ("cover", "a cover"),
    ("tribute", "a tribute act"),
    ("karaoke", "a karaoke version"),
    ("instrumental", "an instrumental"),
    ("remix", "a remix"),
    ("rmx", "a remix"),
    ("bootleg", "a remix"),
    ("mashup", "a mashup"),
    ("slowed", "a slowed version"),
    ("sped", "a sped-up version"),
    ("speed", "a sped-up version"),
    ("nightcore", "a nightcore edit"),
    ("reverb", "a reverb edit"),
    ("8d", "an 8D edit"),
    ("boosted", "a bass-boosted edit"),
    ("acoustic", "an acoustic version"),
    ("piano", "a piano version"),
    ("reaction", "a reaction video"),
    ("tutorial", "a lesson"),
    ("amv", "a fan edit"),
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Judged {
    pub vid: String,
    pub title: String,
    pub artist: String,
    pub dur: u64,
    /// 0..100
    pub confidence: u8,
    pub accepted: bool,
    /// why it was accepted or rejected, for the diagnostics report
    pub why: String,
    /// unclamped score for ordering: two 100% uploads still differ by source
    #[serde(skip)]
    key: i32,
}

/// The wanted song from a library or search row. Uploads are often titled "Artist - Song" under an
/// uploader's channel, so a dash in the title names the artist; "Song – Artist" is recognised too.
pub fn want_of(title: &str, artist: &str, dur: u64) -> ITrack {
    let mut w = ITrack {
        title: title.trim().to_string(),
        artist: artist.trim().to_string(),
        dur,
        ..Default::default()
    };
    for sep in [" - ", " – ", " — "] {
        if let Some((a, b)) = title.split_once(sep) {
            let (a, b) = (a.trim(), b.trim());
            if a.is_empty() || b.is_empty() {
                continue;
            }
            let ch = channel_words(artist);
            let names = |s: &str| {
                let ws = words(s);
                !ws.is_empty() && ws.iter().all(|x| ch.contains(x))
            };
            if names(b) && !names(a) {
                // "Numb (Official Music Video) – Linkin Park"
                w.title = a.to_string();
            } else {
                w.artist = a.to_string();
                w.title = b.to_string();
            }
            break;
        }
    }
    w
}

/// Channel name without the decorations labels add: "LinkinParkVEVO", "Linkin Park - Topic",
/// "Linkin Park Official".
fn channel_words(ch: &str) -> HashSet<String> {
    let low = ch.to_lowercase();
    let low = low.trim_end_matches(" - topic").replace("vevo", " ");
    words(&low)
        .into_iter()
        .filter(|w| !["official", "music", "channel", "tv", "records"].contains(&w.as_str()))
        .collect()
}

fn joined(ws: &HashSet<String>) -> String {
    let mut v: Vec<&String> = ws.iter().collect();
    v.sort();
    v.into_iter().map(String::as_str).collect()
}

/// The wanted artist, as words, without "feat. X" and the like.
fn lead_artist(a: &str) -> Vec<String> {
    let main = a
        .split([',', '&', '/', ';'])
        .next()
        .unwrap_or("")
        .split(" feat")
        .next()
        .unwrap_or("")
        .split(" ft.")
        .next()
        .unwrap_or("");
    words(main)
        .into_iter()
        .filter(|w| !["the", "and", "official", "vevo", "topic"].contains(&w.as_str()))
        .collect()
}

pub fn judge(want: &ITrack, c: &Track) -> Judged {
    let mut out = Judged {
        vid: c.vid.clone(),
        title: c.title.clone(),
        artist: c.artist.clone(),
        dur: c.dur,
        confidence: 0,
        accepted: false,
        why: String::new(),
        key: 0,
    };
    let reject = |mut o: Judged, why: String| {
        o.why = why;
        o
    };
    let title_w = words(&c.title);
    let tset: HashSet<&str> = title_w.iter().map(String::as_str).collect();
    let asked: HashSet<String> = words(&want.title).into_iter().collect();

    // 1. the song's own words, all of them
    let need: Vec<String> = words(&clean_title(&want.title))
        .into_iter()
        .filter(|w| w != "and")
        .collect();
    if need.is_empty() {
        return reject(out, "the wanted title has no words to match".into());
    }
    if let Some(miss) = need.iter().find(|w| !tset.contains(w.as_str())) {
        return reject(out, format!("title lacks “{miss}”"));
    }
    // 2. not another version of it
    for (k, what) in VERSIONS {
        if tset.contains(k) && !asked.contains(k) {
            return reject(out, what.to_string());
        }
    }
    if let Some(v) = other_version(&c.title, &asked) {
        return reject(out, format!("a different version ({v})"));
    }
    if c.title.to_lowercase().contains(" hour") && !want.title.to_lowercase().contains("hour") {
        return reject(out, "a looped hours-long upload".into());
    }
    // 3. by the same artist: the channel, or the title, names them
    let lead = lead_artist(&want.artist);
    let ch = channel_words(&c.artist);
    let channel_is_artist =
        !lead.is_empty() && (ch == lead.iter().cloned().collect() || joined(&ch) == lead.concat());
    let named = |w: &String| {
        tset.contains(w.as_str())
            || ch.contains(w)
            || (w.len() >= 4 && ch.iter().any(|h| h.starts_with(w.as_str())))
    };
    if !lead.is_empty() && !lead.iter().all(named) {
        return reject(out, format!("by someone else ({})", c.artist));
    }
    // 4. the same length. Music videos often run longer than the recording (intro, outro), so the
    // released audio from an official source may be up to a quarter shorter than such an original.
    let topic = c.artist.to_lowercase().ends_with(" - topic");
    let official = topic || channel_is_artist || c.artist.to_lowercase().contains("vevo");
    let mut shorter = false;
    if want.dur > 0 && c.dur > 0 {
        let diff = want.dur.abs_diff(c.dur);
        if diff > (want.dur / 10).max(15_000) {
            if official && c.dur < want.dur && diff <= want.dur / 4 {
                shorter = true;
            } else {
                return reject(out, format!("length differs by {} s", diff / 1000));
            }
        }
    }
    // 5. how sure: the importer's score, then the source
    // the match itself is at most 82%; the rest says how official the source is
    let mut s = 0.82
        * score(
            want,
            &c.title,
            &c.artist,
            if shorter { want.dur } else { c.dur },
        );
    let mut notes: Vec<&str> = vec![];
    if shorter {
        s -= 0.06;
        notes.push("shorter, as the released audio of a music video is");
    }
    let low = c.title.to_lowercase();
    if topic {
        s += 0.2;
        notes.push("YouTube Music track (the released recording)");
    } else if channel_is_artist || c.artist.to_lowercase().contains("vevo") {
        s += 0.15;
        notes.push("the artist's own channel");
    }
    if low.contains("official audio") {
        s += 0.05;
        notes.push("official audio");
    } else if low.contains("official video") || low.contains("official music video") {
        // no bonus: a video may carry an intro or a skit the recording doesn't
        notes.push("official video");
    }
    if want.dur > 0 && c.dur > 0 && want.dur.abs_diff(c.dur) <= 2_000 {
        s += 0.03;
        notes.push("same length to the second");
    }
    if tset.contains("lyrics") || tset.contains("lyric") {
        s -= 0.04;
        notes.push("lyric video");
    }
    out.key = (s * 1000.0).round() as i32;
    out.confidence = (s.clamp(0.0, 1.0) * 100.0).round() as u8;
    out.accepted = out.confidence >= ACCEPT;
    out.why = if out.accepted {
        format!(
            "same title, artist and length{}{}",
            if notes.is_empty() { "" } else { "; " },
            notes.join(", ")
        )
    } else {
        format!("too uncertain ({}%)", out.confidence)
    };
    out
}

/// A bracketed label naming another version ("(Decaf Version)", "[Acoustic Session]", "/ THE FIRST
/// TAKE") that the wanted title doesn't name. The released version's own labels are fine.
fn other_version(title: &str, asked: &HashSet<String>) -> Option<String> {
    const KINDS: [&str; 13] = [
        "version",
        "mix",
        "edit",
        "demo",
        "session",
        "sessions",
        "take",
        "unplugged",
        "rework",
        "reprise",
        "extended",
        "sped",
        "rerecorded",
    ];
    const FINE: [&str; 8] = [
        "original", "album", "studio", "single", "radio", "explicit", "clean", "remaster",
    ];
    let mut parts: Vec<String> = vec![];
    let mut depth = 0;
    let mut cur = String::new();
    for ch in title.chars() {
        match ch {
            '(' | '[' | '【' | '「' | '『' => {
                depth += 1;
                cur.clear();
            }
            ')' | ']' | '】' | '」' | '』' if depth > 0 => {
                depth -= 1;
                parts.push(cur.clone());
            }
            _ if depth > 0 => cur.push(ch),
            _ => {}
        }
    }
    // "Song / THE FIRST TAKE", "Song - Acoustic Version"
    for sep in [" / ", " - ", " – "] {
        if let Some((_, tail)) = title.rsplit_once(sep) {
            parts.push(tail.to_string());
        }
    }
    for p in parts {
        let ws = words(&p);
        if ws.iter().any(|w| FINE.iter().any(|f| w.starts_with(f))) {
            continue;
        }
        if ws
            .iter()
            .any(|w| KINDS.contains(&w.as_str()) && !asked.contains(w))
        {
            return Some(p.trim().to_string());
        }
    }
    None
}

/// Every candidate judged, best first (accepted ones before rejected, then by confidence).
pub fn rank(want: &ITrack, rows: &[Track], except: &str) -> Vec<Judged> {
    let mut seen = HashSet::new();
    let mut v: Vec<Judged> = rows
        .iter()
        .filter(|r| r.vid != except && seen.insert(r.vid.clone()))
        .map(|r| judge(want, r))
        .collect();
    v.sort_by(|a, b| b.accepted.cmp(&a.accepted).then(b.key.cmp(&a.key)));
    v
}

/// Search queries for a replacement, most specific first, without repeats.
pub fn queries(want: &ITrack) -> Vec<String> {
    let t = clean_title(&want.title);
    let a = want.artist.trim();
    let mut v = vec![format!("{a} {t}"), format!("{a} {t} official audio")];
    if !want.album.trim().is_empty() {
        v.push(format!("{a} {t} {}", want.album.trim()));
    }
    let mut seen = HashSet::new();
    v.into_iter()
        .map(|q| q.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|q| !q.is_empty() && seen.insert(q.to_lowercase()))
        .collect()
}

/// Orders free-text search results: rows that contain every word of the query first, versions the
/// query didn't ask for (live, remix…) after, then the order the provider gave.
pub fn order_results(query: &str, rows: Vec<Track>) -> Vec<Track> {
    let q: Vec<String> = words(query);
    let asked: HashSet<&str> = q.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    let mut v: Vec<(i32, usize, Track)> = rows
        .into_iter()
        .filter(|t| t.is_real() && seen.insert(t.vid.clone()))
        .enumerate()
        .map(|(i, t)| {
            let have: HashSet<String> = words(&format!("{} {}", t.title, t.artist))
                .into_iter()
                .collect();
            let mut s = 0;
            if q.iter().all(|w| have.contains(w)) {
                s += 2;
            }
            if VERSIONS
                .iter()
                .any(|(k, _)| have.contains(*k) && !asked.contains(k))
            {
                s -= 2;
            }
            // words the query didn't ask for ("Numb / Encore … JAY-Z"): probably another track
            const NOISE: [&str; 16] = [
                "official",
                "video",
                "music",
                "audio",
                "lyrics",
                "lyric",
                "hd",
                "4k",
                "upgrade",
                "mv",
                "remastered",
                "remaster",
                "visualizer",
                "feat",
                "ft",
                "topic",
            ];
            let extra = have
                .iter()
                .filter(|w| !asked.contains(w.as_str()) && !NOISE.contains(&w.as_str()))
                .count();
            if extra > 2 {
                s -= 1;
            }
            // the channel is the artist the query names (or their YouTube Music channel)
            let ch = channel_words(&t.artist);
            if t.artist.to_lowercase().ends_with(" - topic")
                || (!ch.is_empty() && ch.iter().all(|w| asked.contains(w.as_str())))
            {
                s += 1;
            }
            (s, i, t)
        })
        .collect();
    v.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    v.into_iter().map(|x| x.2).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(vid: &str, title: &str, artist: &str, secs: u64) -> Track {
        Track {
            vid: vid.into(),
            title: title.into(),
            artist: artist.into(),
            dur: secs * 1000,
            thumb: String::new(),
        }
    }

    // real search results for "linkin park numb" (yt-dlp and Piped, December 2026)
    fn numb_rows() -> Vec<Track> {
        vec![
            t(
                "kXYiU_JCYtU",
                "Numb (Official Music Video) [4K UPGRADE] – Linkin Park",
                "Linkin Park",
                188,
            ),
            t("8qJcbeO3Ajs", "Linkin Park - Numb", "LatinHype", 186),
            t("KIfYtDl4B2g", "Linkin Park - Numb (Audio)", "YOUMUSIC", 187),
            t(
                "7i4s-NXfkPk",
                "Numb (Live) - Linkin Park",
                "Linkin Park",
                193,
            ),
            t(
                "C7nExMmmOrc",
                "Linkin Park - Numb (Live In Texas)",
                "Linkin Park",
                197,
            ),
            t(
                "_1oO4wzPCmE",
                "Numb / Encore (Official Audio) - Linkin Park / JAY-Z",
                "Linkin Park",
                207,
            ),
            t("E0oMYDDArhk", "By Myself", "Linkin Park", 190),
            t("GUzaI1McP4M", "Numb (feat. Cour)", "Arc North", 131),
            t("UumDgfy6guA", "NUMB", "XXXTENTACION", 187),
            t("u-IcadiJCrE", "Numb", "Linkin Park - Topic", 188),
        ]
    }

    #[test]
    fn picks_the_original_recording_and_says_why_others_lost() {
        let want = want_of("Numb", "Linkin Park", 188_000);
        let r = rank(&want, &numb_rows(), "5qZQEq_C3vc");
        assert_eq!(r[0].vid, "u-IcadiJCrE", "{r:#?}");
        assert_eq!(r[1].vid, "kXYiU_JCYtU");
        let why = |vid: &str| r.iter().find(|j| j.vid == vid).unwrap().clone();
        assert!(!why("7i4s-NXfkPk").accepted && why("7i4s-NXfkPk").why.contains("live"));
        assert!(!why("UumDgfy6guA").accepted && why("UumDgfy6guA").why.contains("someone else"));
        assert!(!why("GUzaI1McP4M").accepted);
        assert!(!why("E0oMYDDArhk").accepted && why("E0oMYDDArhk").why.contains("title lacks"));
        assert!(
            !why("_1oO4wzPCmE").accepted,
            "the mashup is longer and a different track"
        );
        assert!(why("8qJcbeO3Ajs").accepted && why("8qJcbeO3Ajs").confidence < r[1].confidence);
    }

    #[test]
    fn a_live_original_takes_a_live_upload() {
        let want = want_of("Numb (Live In Texas)", "Linkin Park", 197_000);
        let r = rank(&want, &numb_rows(), "");
        assert_eq!(r[0].vid, "C7nExMmmOrc");
        assert!(r[0].accepted);
    }

    #[test]
    fn the_wanted_artist_is_read_from_an_uploaders_title() {
        let w = want_of("Linkin Park - Numb", "LatinHype", 186_000);
        assert_eq!(
            (w.artist.as_str(), w.title.as_str()),
            ("Linkin Park", "Numb")
        );
        let w = want_of(
            "Numb (Official Music Video) – Linkin Park",
            "Linkin Park",
            0,
        );
        assert_eq!(
            (w.artist.as_str(), w.title.as_str()),
            ("Linkin Park", "Numb (Official Music Video)")
        );
        assert_eq!(
            queries(&w),
            ["Linkin Park Numb", "Linkin Park Numb official audio"]
        );
    }

    #[test]
    fn non_latin_titles_and_punctuation_match() {
        let want = want_of("紅蓮華", "LiSA", 239_000);
        let rows = vec![
            t(
                "a",
                "LiSA 『紅蓮華』 -MUSiC CLiP-",
                "LiSA Official YouTube",
                240,
            ),
            t("b", "紅蓮華 (cover)", "someone", 239),
        ];
        let r = rank(&want, &rows, "");
        assert_eq!(r[0].vid, "a");
        assert!(r[0].accepted && !r[1].accepted);
        let want = want_of("Don't Stop Me Now", "Queen", 209_000);
        let r = rank(
            &want,
            &[t(
                "q",
                "Queen – Don’t Stop Me Now (Official Video)",
                "Queen Official",
                211,
            )],
            "",
        );
        assert!(r[0].accepted, "{r:?}");
    }

    #[test]
    fn another_version_is_refused_and_released_audio_may_be_shorter_than_the_video() {
        // real results for "Sabrina Carpenter Espresso"; the original was the 201 s music video
        let want = want_of("Sabrina Carpenter - Espresso", "Sabrina Carpenter", 201_000);
        let rows = vec![
            t(
                "decaf",
                "Sabrina Carpenter - Espresso (Decaf Version) [Official Audio]",
                "Sabrina Carpenter",
                195,
            ),
            t(
                "audio",
                "Sabrina Carpenter - Espresso (Official Audio)",
                "Sabrina Carpenter",
                176,
            ),
            t("lh", "Sabrina Carpenter - Espresso", "LatinHype", 176),
            t(
                "ft",
                "LiSA - Espresso / THE FIRST TAKE",
                "THE FIRST TAKE",
                200,
            ),
        ];
        let r = rank(&want, &rows, "orig");
        assert_eq!(r[0].vid, "audio", "{r:#?}");
        assert!(r[0].accepted);
        let why = |vid: &str| r.iter().find(|j| j.vid == vid).unwrap().clone();
        assert!(!why("decaf").accepted && why("decaf").why.contains("Decaf"));
        assert!(
            !why("lh").accepted,
            "an unofficial upload doesn't get the shorter allowance"
        );
        assert!(!why("ft").accepted);
        // a song that is itself a named version keeps that version
        let want = want_of("Espresso (Decaf Version)", "Sabrina Carpenter", 195_000);
        assert_eq!(rank(&want, &rows, "")[0].vid, "decaf");
    }

    #[test]
    fn free_text_results_put_full_matches_and_originals_first() {
        let rows = numb_rows();
        let o = order_results("linkin park numb", rows);
        // the artist's own uploads first (YouTube Music track and official video), the live ones later
        let top: HashSet<&str> = o[..2].iter().map(|t| t.vid.as_str()).collect();
        assert_eq!(top, HashSet::from(["u-IcadiJCrE", "kXYiU_JCYtU"]));
        assert!(o.iter().position(|t| t.vid == "7i4s-NXfkPk").unwrap() > 3);
    }
}
