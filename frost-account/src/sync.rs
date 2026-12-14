//! Sync: what is stored on the account server, how songs are named across devices, and how two edits
//! of the same thing are merged.
//!
//! The server keeps records (kind, key, rev, data) per account and gives every write a new revision.
//! A device sends each change with the revision it last saw (`base_rev`); if the server holds a newer
//! one, the write is refused with the current record, the device merges, and tries again. Nothing a
//! device sends can silently replace a newer edit it hasn't seen.
//!
//! Music files never leave the device: a song is described by a `SongRef` (title, artist, album,
//! length; for streamed songs the public video id), and each device maps it to its own copy.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub const KIND_PLAYLIST: &str = "playlist";
pub const KIND_LIKE: &str = "like";
pub const KIND_SETTINGS: &str = "settings";
pub const KINDS: [&str; 3] = [KIND_PLAYLIST, KIND_LIKE, KIND_SETTINGS];
pub const KEY_MAX: usize = 200;
/// one record, serialized (a 10 000-song playlist is about 1.3 MB)
pub const DATA_MAX: usize = 2 * 1024 * 1024;
pub const PUSH_MAX: usize = 500;
pub const PULL_PAGE: usize = 500;
/// everything one account stores
pub const ACCOUNT_MAX_BYTES: i64 = 64 * 1024 * 1024;

/// A stored record. `data: None` is a deletion that other devices learn about.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Record {
    pub kind: String,
    pub key: String,
    pub rev: i64,
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Change {
    pub kind: String,
    pub key: String,
    /// the revision this change was made on; 0 = the record must not exist yet
    pub base_rev: i64,
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum Outcome {
    Ok {
        rev: i64,
    },
    /// the server has a newer version; merge it and send again
    Conflict {
        current: Record,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Pull {
    pub records: Vec<Record>,
    /// pass as `since` next time
    pub rev: i64,
    pub more: bool,
    /// the server knows less than this device does (restored from a backup, or the account was
    /// deleted and made again): forget what was synced and merge everything afresh
    #[serde(default)]
    pub reset: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Push {
    pub changes: Vec<Change>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushResult {
    pub results: Vec<Outcome>,
}

/// A song as other devices see it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct SongRef {
    /// `yt:<video id>` for streamed songs, `song:<artist>|<title>` (normalised) for files
    pub k: String,
    pub t: String,
    pub a: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub al: String,
    /// seconds
    #[serde(default)]
    pub d: u64,
    /// thumbnail URL of a streamed song (public); never a local path
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub art: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlaylistData {
    pub name: String,
    pub items: Vec<SongRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LikeData {
    pub liked: bool,
    pub song: SongRef,
}

/// Lowercase letters and digits, everything else one space.
pub fn norm(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for w in s
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
    {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(w);
    }
    out
}

/// The name a song has on every device. Streamed songs are their video; files are their artist and
/// title, so the same song ripped on two computers is one song.
pub fn song_key(kind: &str, path: &str, artist: &str, title: &str) -> String {
    if kind == "yt" {
        format!("yt:{path}")
    } else {
        let mut k = format!("song:{}|{}", norm(artist), norm(title));
        // KEY_MAX is in bytes; cut on a character boundary
        let mut end = k.len().min(KEY_MAX);
        while !k.is_char_boundary(end) {
            end -= 1;
        }
        k.truncate(end);
        k
    }
}

/// Numbers repeated keys (a playlist may hold a song twice) so each occurrence is its own item.
fn tagged(v: &[String]) -> Vec<(String, usize)> {
    let mut n: HashMap<&str, usize> = HashMap::new();
    v.iter()
        .map(|k| {
            let c = n.entry(k).or_default();
            *c += 1;
            (k.clone(), *c)
        })
        .collect()
}

/// Inserts `x` (the `i`-th item of `seq`) into `out` after the nearest earlier item of `seq` that
/// `out` already holds, or first.
fn insert_anchored(
    out: &mut Vec<(String, usize)>,
    seq: &[(String, usize)],
    i: usize,
    x: (String, usize),
) {
    let at = seq[..i]
        .iter()
        .rev()
        .find_map(|p| out.iter().position(|q| q == p))
        .map_or(0, |p| p + 1);
    out.insert(at, x);
}

/// Three-way merge of a playlist's song keys.
///
/// - only this device changed it: this device's list, with songs it can't play (not on this
///   device) kept where they were;
/// - only the other side changed it: theirs;
/// - both: theirs, minus what this device removed, plus what it added (next to the song it followed).
///
/// `here(key)` says whether this device has the song; a song it doesn't have can't have been
/// removed by it, so it is never dropped.
pub fn merge_items(
    base: &[String],
    ours: &[String],
    theirs: &[String],
    here: &dyn Fn(&str) -> bool,
) -> Vec<String> {
    let visible: Vec<String> = base.iter().filter(|k| here(k)).cloned().collect();
    if ours == visible.as_slice() {
        return theirs.to_vec();
    }
    let (b, o, t) = (tagged(base), tagged(ours), tagged(theirs));
    let bs: HashSet<&(String, usize)> = b.iter().collect();
    let mut out: Vec<(String, usize)>;
    if base == theirs {
        out = o.clone();
        let have: HashSet<(String, usize)> = out.iter().cloned().collect();
        for (i, x) in b.iter().enumerate() {
            if !here(&x.0) && !have.contains(x) {
                insert_anchored(&mut out, &b, i, x.clone());
            }
        }
    } else {
        let os: HashSet<&(String, usize)> = o.iter().collect();
        let removed: HashSet<&(String, usize)> =
            b.iter().filter(|x| here(&x.0) && !os.contains(x)).collect();
        out = t.into_iter().filter(|x| !removed.contains(x)).collect();
        let mut have: HashSet<(String, usize)> = out.iter().cloned().collect();
        for (i, x) in o.iter().enumerate() {
            if bs.contains(x) || have.contains(x) {
                continue;
            }
            insert_anchored(&mut out, &o, i, x.clone());
            have.insert(x.clone());
        }
    }
    out.into_iter().map(|(k, _)| k).collect()
}

/// Per setting: this device's value if it changed it since the last sync, otherwise theirs.
pub fn merge_settings(
    base: &Map<String, Value>,
    ours: &Map<String, Value>,
    theirs: &Map<String, Value>,
) -> Map<String, Value> {
    let mut out = theirs.clone();
    for (k, v) in ours {
        if base.get(k) != Some(v) {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

/// Checks a change before the server stores it.
pub fn check_change(c: &Change) -> Result<usize, String> {
    if !KINDS.contains(&c.kind.as_str()) {
        return Err(format!("unknown kind {:?}", c.kind));
    }
    if c.key.is_empty() || c.key.len() > KEY_MAX || c.key.chars().any(char::is_control) {
        return Err("bad key".into());
    }
    if c.base_rev < 0 {
        return Err("bad base_rev".into());
    }
    let size = match &c.data {
        Some(d) => serde_json::to_string(d)
            .map(|s| s.len())
            .unwrap_or(usize::MAX),
        None => 0,
    };
    if size > DATA_MAX {
        return Err("record too large".into());
    }
    Ok(size)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }
    fn all(_: &str) -> bool {
        true
    }

    #[test]
    fn keys() {
        assert_eq!(norm("  Daft  Punk!! "), "daft punk");
        assert_eq!(norm("Sigur Rós – Sæglópur"), "sigur rós sæglópur");
        assert_eq!(
            song_key("file", "C:/x.mp3", "Daft Punk", "One More Time"),
            "song:daft punk|one more time"
        );
        assert_eq!(
            song_key("file", "/other/path.flac", "DAFT PUNK", "One More Time "),
            "song:daft punk|one more time"
        );
        assert_eq!(song_key("yt", "abc123", "x", "y"), "yt:abc123");
        let long = song_key("file", "p", &"é".repeat(150), "t");
        assert!(long.len() <= KEY_MAX && long.starts_with("song:é"));
    }

    #[test]
    fn only_one_side_changed() {
        // we added and reordered; they didn't change it
        assert_eq!(
            merge_items(&v("a b c"), &v("c a b d"), &v("a b c"), &all),
            v("c a b d")
        );
        // they changed it; we didn't
        assert_eq!(
            merge_items(&v("a b c"), &v("a b c"), &v("b x"), &all),
            v("b x")
        );
    }

    #[test]
    fn both_changed() {
        // they added x at the end; we removed b and added y after a
        assert_eq!(
            merge_items(&v("a b c"), &v("a y c"), &v("a b c x"), &all),
            v("a y c x")
        );
        // both added the same song: once
        assert_eq!(merge_items(&v("a"), &v("a z"), &v("a z"), &all), v("a z"));
        // they removed c, we removed a
        assert_eq!(merge_items(&v("a b c"), &v("b c"), &v("a b"), &all), v("b"));
    }

    #[test]
    fn songs_missing_here_are_kept() {
        let here = |k: &str| k != "m";
        // m isn't on this device; we reorder the rest: m stays after the song it followed
        assert_eq!(
            merge_items(&v("a m b"), &v("b a"), &v("a m b"), &here),
            v("b a m")
        );
        // we removed a: m is not removed with it
        assert_eq!(
            merge_items(&v("a m b"), &v("b"), &v("a m b"), &here),
            v("m b")
        );
        // nothing changed here: theirs as is
        assert_eq!(
            merge_items(&v("a m b"), &v("a b"), &v("a m b q"), &here),
            v("a m b q")
        );
        // both changed: m is still kept
        assert_eq!(
            merge_items(&v("a m b"), &v("a b c"), &v("a m b x"), &here),
            v("a m b c x")
        );
    }

    #[test]
    fn duplicates_are_items() {
        // a song twice; we remove one copy
        assert_eq!(
            merge_items(&v("a b a"), &v("a b"), &v("a b a"), &all),
            v("a b")
        );
        // they add a second copy, we add a third song
        assert_eq!(merge_items(&v("a"), &v("a c"), &v("a a"), &all), v("a c a"));
    }

    #[test]
    fn settings_merge_per_key() {
        let m = |s: Value| s.as_object().unwrap().clone();
        let base = m(serde_json::json!({"theme": "dark", "vizMode": "bars", "glowK": 1}));
        let ours = m(serde_json::json!({"theme": "light", "vizMode": "bars", "glowK": 1}));
        let theirs = m(serde_json::json!({"theme": "dark", "vizMode": "tunnel", "glowK": 1.5}));
        assert_eq!(
            Value::Object(merge_settings(&base, &ours, &theirs)),
            serde_json::json!({"theme": "light", "vizMode": "tunnel", "glowK": 1.5})
        );
    }

    #[test]
    fn changes_are_checked() {
        let c = |kind: &str, key: &str| Change {
            kind: kind.into(),
            key: key.into(),
            base_rev: 0,
            data: None,
        };
        assert!(check_change(&c("playlist", "abc")).is_ok());
        assert!(check_change(&c("tracks", "abc")).is_err());
        assert!(check_change(&c("like", "")).is_err());
        assert!(check_change(&c("like", &"k".repeat(201))).is_err());
        assert!(check_change(&c("like", "a\nb")).is_err());
        let mut big = c("playlist", "p");
        big.data = Some(Value::String("x".repeat(DATA_MAX)));
        assert!(check_change(&big).is_err());
    }
}
