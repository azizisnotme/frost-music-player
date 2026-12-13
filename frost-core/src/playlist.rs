//! Playlist file formats: M3U / M3U8, PLS and Frost JSON. Pure parse and write, no I/O.

use crate::library::LibTrack;
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct Entry {
    /// absolute file path, or empty for streamed entries
    #[serde(default)]
    pub path: String,
    /// YouTube video id for streamed entries
    #[serde(default)]
    pub vid: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    /// milliseconds, 0 when unknown
    #[serde(default)]
    pub dur: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct FrostFile {
    format: String,
    version: u32,
    name: String,
    tracks: Vec<Entry>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Format {
    M3u,
    Pls,
    Json,
}

impl Format {
    pub fn from_path(p: &Path) -> Option<Format> {
        match p.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "m3u" | "m3u8" => Some(Format::M3u),
            "pls" => Some(Format::Pls),
            "json" => Some(Format::Json),
            _ => None,
        }
    }
}

pub(crate) fn youtube_id(s: &str) -> Option<String> {
    let s = s.trim();
    let id = if let Some(i) = s.find("youtube.com/watch?") {
        s[i..]
            .split(['?', '&'])
            .find_map(|kv| kv.strip_prefix("v="))?
    } else if let Some(i) = s.find("youtu.be/") {
        s[i + 9..].split(['?', '&', '/']).next()?
    } else {
        return None;
    };
    crate::audio::valid_id(id).then(|| id.to_string())
}

fn resolve(base: &Path, raw: &str) -> Entry {
    let raw = raw.trim();
    if let Some(vid) = youtube_id(raw) {
        return Entry {
            vid,
            ..Default::default()
        };
    }
    let raw = raw
        .strip_prefix("file:///")
        .map(|r| r.replace("%20", " "))
        .unwrap_or_else(|| raw.to_string());
    let p = Path::new(&raw);
    let full = crate::library::clean_path(&if p.is_absolute() {
        p.to_path_buf()
    } else {
        base.join(p)
    });
    Entry {
        path: full.to_string_lossy().into_owned(),
        ..Default::default()
    }
}

fn split_display(s: &str) -> (String, String) {
    match s.split_once(" - ") {
        Some((a, t)) => (a.trim().to_string(), t.trim().to_string()),
        None => (String::new(), s.trim().to_string()),
    }
}

/// Parse playlist text. `base` is the folder relative paths resolve against.
/// URLs other than YouTube links are skipped and counted in the second value.
pub fn parse(text: &str, fmt: Format, base: &Path) -> Result<(String, Vec<Entry>, usize)> {
    let text = text.trim_start_matches('\u{feff}');
    let mut skipped = 0;
    let is_url = |s: &str| s.contains("://") && !s.starts_with("file:///");
    match fmt {
        Format::Json => {
            let f: FrostFile =
                serde_json::from_str(text).map_err(|e| anyhow!("not a Frost playlist: {e}"))?;
            if f.format != "frost-playlist" {
                return Err(anyhow!("not a Frost playlist (format = {:?})", f.format));
            }
            let tracks = f
                .tracks
                .into_iter()
                .map(|mut e| {
                    if e.vid.is_empty() && !e.path.is_empty() {
                        let r = resolve(base, &e.path);
                        e.path = r.path;
                    }
                    e
                })
                .filter(|e| !e.path.is_empty() || crate::audio::valid_id(&e.vid))
                .collect();
            Ok((f.name, tracks, skipped))
        }
        Format::M3u => {
            let mut out = vec![];
            let mut name = String::new();
            let mut pending: Option<(u64, String)> = None;
            for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
                if let Some(n) = line.strip_prefix("#PLAYLIST:") {
                    name = n.trim().to_string();
                } else if let Some(info) = line.strip_prefix("#EXTINF:") {
                    let (secs, disp) = info.split_once(',').unwrap_or((info, ""));
                    let secs: i64 = secs
                        .split_whitespace()
                        .next()
                        .unwrap_or("0")
                        .parse()
                        .unwrap_or(0);
                    pending = Some((secs.max(0) as u64 * 1000, disp.to_string()));
                } else if line.starts_with('#') {
                    continue;
                } else {
                    let mut e = resolve(base, line);
                    if e.vid.is_empty() && is_url(line) {
                        skipped += 1;
                        pending = None;
                        continue;
                    }
                    if let Some((dur, disp)) = pending.take() {
                        e.dur = dur;
                        (e.artist, e.title) = split_display(&disp);
                    }
                    out.push(e);
                }
            }
            Ok((name, out, skipped))
        }
        Format::Pls => {
            if !text
                .lines()
                .any(|l| l.trim().eq_ignore_ascii_case("[playlist]"))
            {
                return Err(anyhow!("not a PLS file: missing [playlist] header"));
            }
            let mut rows: std::collections::BTreeMap<u32, (String, String, i64)> =
                Default::default();
            for line in text.lines() {
                let Some((k, v)) = line.split_once('=') else {
                    continue;
                };
                let k = k.trim().to_ascii_lowercase();
                for (prefix, slot) in [("file", 0), ("title", 1), ("length", 2)] {
                    if let Some(n) = k.strip_prefix(prefix).and_then(|n| n.parse::<u32>().ok()) {
                        let r = rows.entry(n).or_default();
                        match slot {
                            0 => r.0 = v.trim().to_string(),
                            1 => r.1 = v.trim().to_string(),
                            _ => r.2 = v.trim().parse().unwrap_or(0),
                        }
                    }
                }
            }
            let mut out = vec![];
            for (_, (file, title, len)) in rows {
                if file.is_empty() {
                    continue;
                }
                let mut e = resolve(base, &file);
                if e.vid.is_empty() && is_url(&file) {
                    skipped += 1;
                    continue;
                }
                (e.artist, e.title) = split_display(&title);
                e.dur = len.max(0) as u64 * 1000;
                out.push(e);
            }
            Ok((String::new(), out, skipped))
        }
    }
}

fn location(t: &LibTrack) -> String {
    if t.kind == "yt" {
        format!("https://www.youtube.com/watch?v={}", t.path)
    } else {
        t.path.clone()
    }
}

fn display(t: &LibTrack) -> String {
    if t.artist.is_empty() {
        t.title.clone()
    } else {
        format!("{} - {}", t.artist, t.title)
    }
}

pub fn write(name: &str, tracks: &[LibTrack], fmt: Format) -> String {
    match fmt {
        Format::M3u => {
            let mut s = String::from("#EXTM3U\n");
            if !name.is_empty() {
                s.push_str(&format!("#PLAYLIST:{name}\n"));
            }
            for t in tracks {
                s.push_str(&format!(
                    "#EXTINF:{},{}\n{}\n",
                    t.dur / 1000,
                    display(t),
                    location(t)
                ));
            }
            s
        }
        Format::Pls => {
            let mut s = String::from("[playlist]\n");
            for (i, t) in tracks.iter().enumerate() {
                let n = i + 1;
                s.push_str(&format!(
                    "File{n}={}\nTitle{n}={}\nLength{n}={}\n",
                    location(t),
                    display(t),
                    t.dur / 1000
                ));
            }
            s.push_str(&format!("NumberOfEntries={}\nVersion=2\n", tracks.len()));
            s
        }
        Format::Json => {
            let f = FrostFile {
                format: "frost-playlist".into(),
                version: 1,
                name: name.to_string(),
                tracks: tracks
                    .iter()
                    .map(|t| Entry {
                        path: if t.kind == "file" {
                            t.path.clone()
                        } else {
                            String::new()
                        },
                        vid: if t.kind == "yt" {
                            t.path.clone()
                        } else {
                            String::new()
                        },
                        title: t.title.clone(),
                        artist: t.artist.clone(),
                        album: t.album.clone(),
                        dur: t.dur,
                    })
                    .collect(),
            };
            serde_json::to_string_pretty(&f).unwrap_or_default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(p: &str) -> String {
        crate::library::clean_path(Path::new(p))
            .to_string_lossy()
            .into_owned()
    }

    fn t(kind: &str, path: &str) -> LibTrack {
        LibTrack {
            kind: kind.into(),
            path: path.into(),
            title: "Song".into(),
            artist: "Band".into(),
            dur: 61_500,
            ..Default::default()
        }
    }

    #[test]
    fn m3u_reads_extinf_relative_paths_and_skips_radio_urls() {
        let base = Path::new("C:/Music");
        let txt = "\u{feff}#EXTM3U\n#EXTINF:61,Band - Song\nsub/a.mp3\nhttp://radio.example/stream\n#EXTINF:5,x\nhttps://youtu.be/dQw4w9WgXcQ\nD:/abs/b.flac\n";
        let (_, e, skipped) = parse(txt, Format::M3u, base).unwrap();
        assert_eq!(skipped, 1);
        assert_eq!(e.len(), 3);
        assert_eq!(
            (e[0].artist.as_str(), e[0].title.as_str(), e[0].dur),
            ("Band", "Song", 61_000)
        );
        assert_eq!(e[0].path, n("C:/Music/sub/a.mp3"));
        assert_eq!(e[1].vid, "dQw4w9WgXcQ");
        assert_eq!(e[2].path, n("D:/abs/b.flac"));
    }

    #[test]
    fn pls_reads_numbered_keys_in_order() {
        let txt = "[playlist]\nFile2=/m/b.mp3\nTitle2=B\nFile1=/m/a.mp3\nTitle1=X - A\nLength1=10\nNumberOfEntries=2\n";
        let (_, e, _) = parse(txt, Format::Pls, Path::new("/")).unwrap();
        assert_eq!(
            e.iter().map(|x| x.title.as_str()).collect::<Vec<_>>(),
            ["A", "B"]
        );
        assert_eq!(e[0].dur, 10_000);
        assert!(parse("File1=x", Format::Pls, Path::new("/")).is_err());
    }

    #[test]
    fn every_format_round_trips() {
        let tracks = [t("file", "/m/a.mp3"), t("yt", "dQw4w9WgXcQ")];
        for fmt in [Format::M3u, Format::Pls, Format::Json] {
            let text = write("Mix", &tracks, fmt);
            let (name, e, skipped) = parse(&text, fmt, Path::new("/")).unwrap();
            assert_eq!(skipped, 0, "{fmt:?}");
            assert_eq!(e.len(), 2, "{fmt:?}");
            assert_eq!(e[0].path, n("/m/a.mp3"), "{fmt:?}");
            assert_eq!(e[1].vid, "dQw4w9WgXcQ", "{fmt:?}");
            assert_eq!(e[0].title, "Song", "{fmt:?}");
            if fmt != Format::Pls {
                assert_eq!(name, "Mix");
            }
        }
    }

    #[test]
    fn foreign_json_is_rejected() {
        assert!(parse(
            "{\"format\":\"other\",\"version\":1,\"name\":\"\",\"tracks\":[]}",
            Format::Json,
            Path::new("/")
        )
        .is_err());
        assert!(parse("[1,2]", Format::Json, Path::new("/")).is_err());
    }
}
