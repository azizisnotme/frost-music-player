//! Local music library: tracks (files and streamed `yt:` rows), playlists, play stats,
//! favorites and a small key/value store for UI state. One SQLite file.

use anyhow::{anyhow, Result};
use lofty::prelude::*;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const AUDIO_EXTS: &[&str] = &[
    "mp3", "m4a", "aac", "flac", "wav", "ogg", "oga", "opus", "webm",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct LibTrack {
    pub id: i64,
    /// `file` or `yt`
    pub kind: String,
    /// filesystem path for `file`, video id for `yt`
    pub path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub genre: String,
    pub year: u32,
    pub track_no: u32,
    pub dur: u64,
    /// cached cover path for `file`, thumbnail URL for `yt`, or empty
    pub art: String,
    pub added: i64,
    pub fav: bool,
    pub plays: i64,
    pub last_played: i64,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Playlist {
    pub id: i64,
    pub name: String,
    pub created: i64,
    pub updated: i64,
    pub tracks: Vec<i64>,
}

/// Fallback metadata, used when a file has no tags (downloads carry their source's metadata).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Hint {
    pub title: String,
    pub artist: String,
    pub album: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct ScanReport {
    pub found: usize,
    pub added: usize,
    pub updated: usize,
    pub removed: usize,
    /// audio files that were not imported because Frost can't play them (format, codec, damage)
    pub skipped: usize,
    /// files or folders that could not be read at all (permissions, I/O errors)
    pub failed: usize,
    /// one line per skipped or failed file, capped at `MAX_ISSUES`; the counts above are exact
    pub issues: Vec<Issue>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Issue {
    pub path: String,
    /// `skipped` or `failed`
    pub kind: &'static str,
    pub reason: String,
}

const MAX_ISSUES: usize = 5000;

impl ScanReport {
    pub fn note(&mut self, path: &Path, kind: &'static str, reason: String) {
        if kind == "skipped" {
            self.skipped += 1;
        } else {
            self.failed += 1;
        }
        if self.issues.len() < MAX_ISSUES {
            self.issues.push(Issue {
                path: path.to_string_lossy().into_owned(),
                kind,
                reason,
            });
        }
    }

    /// Adds another report's counts and issues (one scan per folder).
    pub fn merge(&mut self, r: ScanReport) {
        self.found += r.found;
        self.added += r.added;
        self.updated += r.updated;
        self.removed += r.removed;
        self.skipped += r.skipped;
        self.failed += r.failed;
        let room = MAX_ISSUES.saturating_sub(self.issues.len());
        self.issues.extend(r.issues.into_iter().take(room));
    }

    /// Plain-text report the user can open: totals, then every skipped or failed file and why.
    pub fn text(&self) -> String {
        let mut s = format!(
            "Frost import report\n\nAudio files found: {}\nImported (new): {}\nUpdated: {}\nRemoved (gone from disk): {}\nSkipped (can't be played): {}\nFailed (couldn't be read): {}\n",
            self.found, self.added, self.updated, self.removed, self.skipped, self.failed
        );
        if !self.issues.is_empty() {
            s.push('\n');
            for i in &self.issues {
                s.push_str(&format!(
                    "{}\t{}\t{}\n",
                    i.kind.to_uppercase(),
                    i.reason,
                    i.path
                ));
            }
            if self.skipped + self.failed > self.issues.len() {
                s.push_str(&format!(
                    "\n({} more not listed)\n",
                    self.skipped + self.failed - self.issues.len()
                ));
            }
        }
        s
    }
}

/// Audio formats people have in their folders that WebView2 (Frost's audio engine) cannot decode.
/// They are reported by name instead of being silently ignored.
const UNPLAYABLE_EXTS: &[(&str, &str)] = &[
    ("wma", "Windows Media Audio (WMA)"),
    ("aif", "AIFF"),
    ("aiff", "AIFF"),
    ("aifc", "AIFF-C"),
    ("ape", "Monkey's Audio (APE)"),
    ("wv", "WavPack"),
    ("mpc", "Musepack"),
    ("dsf", "DSD (DSF)"),
    ("dff", "DSD (DFF)"),
    ("spx", "Speex"),
    ("mka", "Matroska audio (MKA)"),
    ("ac3", "Dolby Digital (AC-3)"),
    ("amr", "AMR"),
    ("ra", "RealAudio"),
    ("mid", "MIDI"),
    ("midi", "MIDI"),
];

fn ext_of(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// An audio file Frost recognises, whether or not it can play it.
fn audio_like(path: &Path) -> bool {
    let e = ext_of(path);
    AUDIO_EXTS.contains(&e.as_str()) || UNPLAYABLE_EXTS.iter().any(|(x, _)| *x == e)
}

/// Why a file can't be played; carried through `anyhow` so a scan can tell it from an I/O error.
#[derive(Debug)]
pub struct Unplayable(pub String);
impl std::fmt::Display for Unplayable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Unplayable {}

/// The format tag of a RIFF/WAVE file's `fmt ` chunk (1 = PCM, 3 = float, 0xFFFE = extensible).
fn wav_format_tag(path: &Path) -> Option<u16> {
    use std::io::Read;
    let mut head = [0u8; 4096];
    let n = std::fs::File::open(path).ok()?.read(&mut head).ok()?;
    let head = &head[..n];
    if head.len() < 12 || &head[0..4] != b"RIFF" || &head[8..12] != b"WAVE" {
        return None;
    }
    let mut at = 12;
    while at + 10 <= head.len() {
        let size = u32::from_le_bytes(head[at + 4..at + 8].try_into().ok()?) as usize;
        if &head[at..at + 4] == b"fmt " {
            return Some(u16::from_le_bytes([head[at + 8], head[at + 9]]));
        }
        at = at.checked_add(8 + size + (size & 1))?;
    }
    None
}

/// Whether WebView2 can play this file, with a specific reason when it can't: missing, a format or
/// codec it has no decoder for (looked up inside the container, e.g. ALAC in .m4a), or damaged.
pub fn playability(path: &Path) -> std::result::Result<(), String> {
    use lofty::file::{AudioFile, FileType};
    if !path.is_file() {
        return Err("missing: the file was moved or deleted".into());
    }
    let ext = ext_of(path);
    if let Some((_, name)) = UNPLAYABLE_EXTS.iter().find(|(x, _)| *x == ext) {
        return Err(format!("unsupported format: {name}"));
    }
    let f = match lofty::read_from_path(path) {
        Ok(f) => f,
        // lofty can't parse compressed WAVs (ADPCM, GSM…), which are valid files with an unplayable codec
        Err(e) => {
            return Err(match wav_format_tag(path) {
                Some(tag) if tag != 1 && tag != 3 && tag != 0xFFFE => format!(
                "unsupported codec: WAV format 0x{tag:04X} (only PCM and floating-point WAV play)"
            ),
                _ => format!("damaged or not an audio file ({e})"),
            })
        }
    };
    let named = match f.file_type() {
        FileType::Aiff => Some("AIFF"),
        FileType::Ape => Some("Monkey's Audio (APE)"),
        FileType::Dff | FileType::Dsf => Some("DSD"),
        FileType::Mpc => Some("Musepack"),
        FileType::Speex => Some("Speex"),
        FileType::WavPack => Some("WavPack"),
        _ => None,
    };
    if let Some(n) = named {
        return Err(format!("unsupported format: {n}"));
    }
    let open = || std::fs::File::open(path).map_err(|e| format!("can't open: {e}"));
    match f.file_type() {
        FileType::Mp4 => {
            let m =
                lofty::mp4::Mp4File::read_from(&mut open()?, lofty::config::ParseOptions::new())
                    .map_err(|e| format!("damaged MP4/M4A ({e})"))?;
            if m.properties().codec() == Some(lofty::mp4::Mp4Codec::ALAC) {
                return Err("unsupported codec: Apple Lossless (ALAC) in .m4a".into());
            }
        }
        FileType::Wav => {
            let w = lofty::iff::wav::WavFile::read_from(
                &mut open()?,
                lofty::config::ParseOptions::new(),
            )
            .map_err(|e| format!("damaged WAV ({e})"))?;
            if let lofty::iff::wav::WavFormat::Other(tag) = w.properties().format() {
                return Err(format!(
                    "unsupported codec: WAV format 0x{tag:04X} (only PCM and floating-point WAV play)"
                ));
            }
        }
        _ => {}
    }
    Ok(())
}

pub struct Library {
    conn: Mutex<Connection>,
    art_dir: PathBuf,
}

/// Owners of offline copies for one playlist follow its streamed songs, when it is marked offline.
fn sync_owners(tx: &rusqlite::Transaction, id: i64) -> Result<()> {
    let owner = format!("pl:{id}");
    tx.execute("DELETE FROM offline_owners WHERE owner = ?1", [&owner])?;
    tx.execute(
        "INSERT OR IGNORE INTO offline_owners (track, owner)
         SELECT DISTINCT i.track, ?2 FROM playlist_items i JOIN tracks t ON t.id = i.track
         WHERE i.playlist = ?1 AND t.kind = 'yt' AND EXISTS (SELECT 1 FROM offline_lists WHERE playlist = ?1)",
        params![id, owner],
    )?;
    Ok(())
}

const OFF_COLS: &str =
    "track, state, path, source, license, title, artist, dur, confidence, note, job, checked";

/// One streamed song's offline copy (see the `offline_files` table).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct OfflineFile {
    pub track: i64,
    /// none | queued | done | failed
    pub state: String,
    pub path: String,
    /// the archive.org file it came from
    pub source: String,
    pub license: String,
    pub title: String,
    pub artist: String,
    pub dur: u64,
    pub confidence: i64,
    /// why there is no copy, or why it failed
    pub note: String,
    pub job: u64,
    pub checked: i64,
}

impl OfflineFile {
    fn from_row(r: &Row) -> rusqlite::Result<Self> {
        Ok(OfflineFile {
            track: r.get(0)?,
            state: r.get(1)?,
            path: r.get(2)?,
            source: r.get(3)?,
            license: r.get(4)?,
            title: r.get(5)?,
            artist: r.get(6)?,
            dur: r.get::<_, i64>(7)? as u64,
            confidence: r.get(8)?,
            note: r.get(9)?,
            job: r.get::<_, i64>(10)? as u64,
            checked: r.get(11)?,
        })
    }
}

/// Where a streamed song plays from (see the `sources` table).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Source {
    pub orig: String,
    /// "replaced": `vid` plays instead of `orig`; "unavailable": no upload matched
    pub state: String,
    pub vid: String,
    pub confidence: i64,
    pub title: String,
    pub artist: String,
    pub dur: u64,
    pub alt_title: String,
    pub alt_artist: String,
    pub alt_dur: u64,
    /// why the original didn't play (audio::Failure, snake_case)
    pub failure: String,
    pub found: i64,
    pub checked: i64,
    /// the diagnostics text of the last search
    pub report: String,
}

impl Source {
    fn from_row(r: &Row) -> rusqlite::Result<Source> {
        Ok(Source {
            orig: r.get(0)?,
            state: r.get(1)?,
            vid: r.get(2)?,
            confidence: r.get(3)?,
            title: r.get(4)?,
            artist: r.get(5)?,
            dur: r.get::<_, i64>(6)?.max(0) as u64,
            alt_title: r.get(7)?,
            alt_artist: r.get(8)?,
            alt_dur: r.get::<_, i64>(9)?.max(0) as u64,
            failure: r.get(10)?,
            found: r.get(11)?,
            checked: r.get(12)?,
            report: r.get(13)?,
        })
    }
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn is_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn hash_of(s: &str) -> String {
    let mut h = DefaultHasher::new();
    s.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// `Artist - Title.mp3` → (artist, title); otherwise ("", stem).
pub fn guess_from_name(path: &Path) -> (String, String) {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .replace('_', " ");
    let stem = stem.trim();
    let stem = stem
        .trim_start_matches(|c: char| c.is_ascii_digit())
        .trim_start_matches(['.', '-', ' '])
        .trim();
    let stem = if stem.is_empty() {
        path.file_stem().and_then(|s| s.to_str()).unwrap_or("")
    } else {
        stem
    };
    match stem.split_once(" - ") {
        Some((a, t)) if !a.trim().is_empty() && !t.trim().is_empty() => {
            (a.trim().to_string(), t.trim().to_string())
        }
        _ => (String::new(), stem.to_string()),
    }
}

/// One spelling per file: native separators, `.` and `..` resolved. Library rows are keyed by this.
pub fn clean_path(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

const COLS: &str = "id, kind, path, title, artist, album, album_artist, genre, year, track_no, dur, art, added, fav, plays, last_played, source";

fn row_track(r: &Row) -> rusqlite::Result<LibTrack> {
    Ok(LibTrack {
        id: r.get(0)?,
        kind: r.get(1)?,
        path: r.get(2)?,
        title: r.get(3)?,
        artist: r.get(4)?,
        album: r.get(5)?,
        album_artist: r.get(6)?,
        genre: r.get(7)?,
        year: r.get(8)?,
        track_no: r.get(9)?,
        dur: r.get::<_, i64>(10)? as u64,
        art: r.get(11)?,
        added: r.get(12)?,
        fav: r.get::<_, i64>(13)? != 0,
        plays: r.get(14)?,
        last_played: r.get(15)?,
        source: r.get(16)?,
    })
}

impl Library {
    pub fn open(db: &Path, art_dir: PathBuf) -> Result<Self> {
        std::fs::create_dir_all(&art_dir).ok();
        Self::init(Connection::open(db)?, art_dir)
    }

    /// Opens the library; a file SQLite can't read is moved aside (never deleted) and a fresh
    /// library starts in its place. Returns the path it was moved to, if that happened.
    pub fn open_or_recover(db: &Path, art_dir: PathBuf) -> Result<(Self, Option<PathBuf>)> {
        let healthy = |c: &Connection| {
            c.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))
                .map(|v| v == "ok")
                .unwrap_or(false)
        };
        match Connection::open(db) {
            Ok(c) if healthy(&c) => return Ok((Self::init(c, art_dir)?, None)),
            Ok(c) => drop(c),
            Err(_) => {}
        }
        if !db.exists() {
            return Ok((Self::open(db, art_dir)?, None));
        }
        let aside = db.with_extension(format!("damaged-{}.sqlite", now()));
        std::fs::rename(db, &aside)?;
        for ext in ["sqlite-wal", "sqlite-shm"] {
            let side = db.with_extension(ext);
            if side.exists() {
                let _ = std::fs::rename(&side, aside.with_extension(ext));
            }
        }
        Ok((Self::open(db, art_dir)?, Some(aside)))
    }

    pub fn memory(art_dir: PathBuf) -> Result<Self> {
        Self::init(Connection::open_in_memory()?, art_dir)
    }

    fn init(conn: Connection, art_dir: PathBuf) -> Result<Self> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS tracks (
                id INTEGER PRIMARY KEY,
                kind TEXT NOT NULL DEFAULT 'file',
                path TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL DEFAULT '',
                artist TEXT NOT NULL DEFAULT '',
                album TEXT NOT NULL DEFAULT '',
                album_artist TEXT NOT NULL DEFAULT '',
                genre TEXT NOT NULL DEFAULT '',
                year INTEGER NOT NULL DEFAULT 0,
                track_no INTEGER NOT NULL DEFAULT 0,
                dur INTEGER NOT NULL DEFAULT 0,
                art TEXT NOT NULL DEFAULT '',
                size INTEGER NOT NULL DEFAULT 0,
                mtime INTEGER NOT NULL DEFAULT 0,
                added INTEGER NOT NULL DEFAULT 0,
                fav INTEGER NOT NULL DEFAULT 0,
                plays INTEGER NOT NULL DEFAULT 0,
                last_played INTEGER NOT NULL DEFAULT 0,
                source TEXT NOT NULL DEFAULT 'local'
            );
            CREATE TABLE IF NOT EXISTS playlists (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                created INTEGER NOT NULL,
                updated INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS playlist_items (
                playlist INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
                pos INTEGER NOT NULL,
                track INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS playlist_items_pl ON playlist_items(playlist, pos);
            CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
            -- where a streamed song actually plays from. `orig` is the song's identity (the upload it
            -- was added from) and never changes; `vid` is the upload that plays when the original
            -- can't. The library row keeps the original title and artist.
            CREATE TABLE IF NOT EXISTS sources (
                orig TEXT PRIMARY KEY,
                state TEXT NOT NULL,
                vid TEXT NOT NULL DEFAULT '',
                confidence INTEGER NOT NULL DEFAULT 0,
                title TEXT NOT NULL DEFAULT '',
                artist TEXT NOT NULL DEFAULT '',
                dur INTEGER NOT NULL DEFAULT 0,
                alt_title TEXT NOT NULL DEFAULT '',
                alt_artist TEXT NOT NULL DEFAULT '',
                alt_dur INTEGER NOT NULL DEFAULT 0,
                failure TEXT NOT NULL DEFAULT '',
                found INTEGER NOT NULL DEFAULT 0,
                checked INTEGER NOT NULL DEFAULT 0,
                report TEXT NOT NULL DEFAULT ''
            );
            -- offline copies of streamed songs, from a source that permits keeping them (an openly
            -- licensed Internet Archive file of the same recording). `state`: none (searched, no
            -- authorized copy), queued, done, failed. No foreign key: a removed song's row must
            -- survive long enough for its file to be deleted.
            CREATE TABLE IF NOT EXISTS offline_files (
                track INTEGER PRIMARY KEY,
                state TEXT NOT NULL,
                path TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT '',
                license TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                artist TEXT NOT NULL DEFAULT '',
                dur INTEGER NOT NULL DEFAULT 0,
                confidence INTEGER NOT NULL DEFAULT 0,
                note TEXT NOT NULL DEFAULT '',
                job INTEGER NOT NULL DEFAULT 0,
                checked INTEGER NOT NULL DEFAULT 0
            );
            -- who needs a song's offline copy: 'pl:<playlist id>' or 'save' (kept on its own).
            -- The copy is deleted when its last owner goes.
            CREATE TABLE IF NOT EXISTS offline_owners (
                track INTEGER NOT NULL,
                owner TEXT NOT NULL,
                PRIMARY KEY (track, owner)
            );
            CREATE TABLE IF NOT EXISTS offline_lists (playlist INTEGER PRIMARY KEY);",
        )?;
        Ok(Library {
            conn: Mutex::new(conn),
            art_dir,
        })
    }

    fn db(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| anyhow!("library lock poisoned"))
    }

    /// Rewrites stored paths when the folder the app lives in has moved (iOS does this with every
    /// update). `home` is remembered; when it differs from last time, paths below the old one follow.
    pub fn follow_container(&self, home: &str) -> Result<usize> {
        const KEY: &str = "container.home";
        let was = self.state_get(KEY)?.unwrap_or_default();
        if was == home {
            return Ok(0);
        }
        let mut n = 0;
        if !was.is_empty() {
            let (from, to) = (format!("{was}/"), format!("{home}/"));
            let mut db = self.db()?;
            let tx = db.transaction()?;
            for (table, col) in [
                ("tracks", "path"),
                ("tracks", "art"),
                ("offline_files", "path"),
            ] {
                n += tx.execute(
                    &format!(
                        "UPDATE OR IGNORE {table} SET {col} = ?2 || substr({col}, length(?1) + 1)
                         WHERE substr({col}, 1, length(?1)) = ?1"
                    ),
                    [&from, &to],
                )?;
            }
            tx.commit()?;
        }
        self.state_set(KEY, home)?;
        Ok(n)
    }

    pub fn art_dir(&self) -> &Path {
        &self.art_dir
    }

    // ---------- tracks ----------

    pub fn all(&self) -> Result<Vec<LibTrack>> {
        let db = self.db()?;
        let mut st = db.prepare(&format!(
            "SELECT {COLS} FROM tracks ORDER BY added DESC, id DESC"
        ))?;
        let rows = st
            .query_map([], row_track)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get(&self, id: i64) -> Result<Option<LibTrack>> {
        let db = self.db()?;
        Ok(db
            .query_row(
                &format!("SELECT {COLS} FROM tracks WHERE id = ?1"),
                [id],
                row_track,
            )
            .optional()?)
    }

    pub fn by_path(&self, path: &str) -> Result<Option<LibTrack>> {
        let db = self.db()?;
        Ok(db
            .query_row(
                &format!("SELECT {COLS} FROM tracks WHERE path = ?1"),
                [path],
                row_track,
            )
            .optional()?)
    }

    /// Insert or refresh a streamed track so it can be favorited, counted and put in playlists.
    pub fn upsert_remote(
        &self,
        vid: &str,
        title: &str,
        artist: &str,
        dur: u64,
        thumb: &str,
    ) -> Result<LibTrack> {
        {
            let db = self.db()?;
            db.execute(
                "INSERT INTO tracks (kind, path, title, artist, dur, art, added, source)
                 VALUES ('yt', ?1, ?2, ?3, ?4, ?5, ?6, 'stream')
                 ON CONFLICT(path) DO UPDATE SET title = ?2, artist = ?3, dur = ?4, art = ?5",
                params![vid, title, artist, dur as i64, thumb, now()],
            )?;
        }
        self.by_path(vid)?
            .ok_or_else(|| anyhow!("remote row vanished"))
    }

    pub fn source(&self, orig: &str) -> Result<Option<Source>> {
        Ok(self
            .db()?
            .query_row(
                "SELECT orig, state, vid, confidence, title, artist, dur, alt_title, alt_artist,
                        alt_dur, failure, found, checked, report FROM sources WHERE orig = ?1",
                [orig],
                Source::from_row,
            )
            .optional()?)
    }

    pub fn put_source(&self, s: &Source) -> Result<()> {
        self.db()?.execute(
            "INSERT OR REPLACE INTO sources (orig, state, vid, confidence, title, artist, dur,
                alt_title, alt_artist, alt_dur, failure, found, checked, report)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                s.orig,
                s.state,
                s.vid,
                s.confidence,
                s.title,
                s.artist,
                s.dur as i64,
                s.alt_title,
                s.alt_artist,
                s.alt_dur as i64,
                s.failure,
                s.found,
                s.checked,
                s.report
            ],
        )?;
        Ok(())
    }

    pub fn source_checked(&self, orig: &str) -> Result<()> {
        self.db()?.execute(
            "UPDATE sources SET checked = ?2 WHERE orig = ?1",
            params![orig, now()],
        )?;
        Ok(())
    }

    /// Every upload a library song can play from: the video ids of streamed rows and the uploads that
    /// replace them. Cached audio for anything outside this set belongs to no song.
    pub fn stream_vids(&self) -> Result<std::collections::HashSet<String>> {
        let db = self.db()?;
        let mut st = db.prepare(
            "SELECT t.path, coalesce(s.vid, '') FROM tracks t
             LEFT JOIN sources s ON s.orig = t.path WHERE t.kind = 'yt'",
        )?;
        let mut out = std::collections::HashSet::new();
        for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (a, b) = r?;
            out.insert(a);
            if !b.is_empty() {
                out.insert(b);
            }
        }
        Ok(out)
    }

    pub fn sources(&self) -> Result<Vec<Source>> {
        let db = self.db()?;
        let mut st = db.prepare(
            "SELECT orig, state, vid, confidence, title, artist, dur, alt_title, alt_artist,
                    alt_dur, failure, found, checked, report FROM sources ORDER BY checked DESC LIMIT 500",
        )?;
        let rows = st.query_map([], Source::from_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn set_fav(&self, id: i64, fav: bool) -> Result<()> {
        self.db()?.execute(
            "UPDATE tracks SET fav = ?2 WHERE id = ?1",
            params![id, fav as i64],
        )?;
        Ok(())
    }

    /// Forgets play counts and last-played times (Settings › Privacy).
    pub fn clear_history(&self) -> Result<()> {
        self.db()?
            .execute("UPDATE tracks SET plays = 0, last_played = 0", [])?;
        Ok(())
    }

    pub fn played(&self, id: i64) -> Result<()> {
        self.db()?.execute(
            "UPDATE tracks SET plays = plays + 1, last_played = ?2 WHERE id = ?1",
            params![id, now()],
        )?;
        Ok(())
    }

    /// Removes rows from the library only. Files on disk are never touched.
    pub fn remove(&self, ids: &[i64]) -> Result<usize> {
        let mut db = self.db()?;
        let tx = db.transaction()?;
        let mut n = 0;
        for id in ids {
            n += tx.execute("DELETE FROM tracks WHERE id = ?1", [id])?;
            tx.execute("DELETE FROM offline_owners WHERE track = ?1", [id])?;
        }
        tx.commit()?;
        Ok(n)
    }

    /// Groups of ids that look like the same song (same title, artist, and length within 2s).
    pub fn duplicates(&self) -> Result<Vec<Vec<i64>>> {
        let rows = self.all()?;
        let mut groups: std::collections::HashMap<(String, String), Vec<(i64, u64)>> =
            Default::default();
        for t in rows.iter().filter(|t| t.kind == "file") {
            let key = (
                t.title.trim().to_lowercase(),
                t.artist.trim().to_lowercase(),
            );
            groups.entry(key).or_default().push((t.id, t.dur));
        }
        let mut out = vec![];
        for (_, mut g) in groups {
            if g.len() < 2 {
                continue;
            }
            g.sort_by_key(|x| x.1);
            let mut cur = vec![g[0]];
            for w in g.into_iter().skip(1) {
                if w.1.abs_diff(cur.last().unwrap().1) <= 2000 {
                    cur.push(w);
                } else {
                    if cur.len() > 1 {
                        out.push(cur.iter().map(|x| x.0).collect());
                    }
                    cur = vec![w];
                }
            }
            if cur.len() > 1 {
                out.push(cur.iter().map(|x| x.0).collect());
            }
        }
        Ok(out)
    }

    /// True when a local file with this title and artist is already in the library.
    pub fn has_song(&self, title: &str, artist: &str) -> Result<bool> {
        let db = self.db()?;
        let n: i64 = db.query_row(
            "SELECT COUNT(*) FROM tracks WHERE kind = 'file' AND lower(trim(title)) = lower(trim(?1)) AND lower(trim(artist)) = lower(trim(?2))",
            params![title, artist],
            |r| r.get(0),
        )?;
        Ok(n > 0)
    }

    // ---------- scanning ----------

    fn save_art(&self, key: &str, data: &[u8], mime: Option<&lofty::picture::MimeType>) -> String {
        let ext = match mime {
            Some(lofty::picture::MimeType::Png) => "png",
            Some(lofty::picture::MimeType::Gif) => "gif",
            Some(lofty::picture::MimeType::Bmp) => "bmp",
            _ => "jpg",
        };
        let path = self.art_dir.join(format!("{}.{ext}", hash_of(key)));
        if !path.is_file() && std::fs::write(&path, data).is_err() {
            return String::new();
        }
        path.to_string_lossy().into_owned()
    }

    fn read_file(&self, path: &Path, hint: Option<&Hint>, prefer_tags: bool) -> LibTrack {
        let (g_artist, g_title) = guess_from_name(path);
        let mut t = LibTrack {
            kind: "file".into(),
            path: path.to_string_lossy().into_owned(),
            source: "local".into(),
            ..Default::default()
        };
        if let Ok(f) = lofty::read_from_path(path) {
            t.dur = f.properties().duration().as_millis() as u64;
            if let Some(tag) = f.primary_tag().or_else(|| f.first_tag()) {
                if prefer_tags {
                    t.title = tag
                        .title()
                        .map(|s| s.trim().to_string())
                        .unwrap_or_default();
                    t.artist = tag
                        .artist()
                        .map(|s| s.trim().to_string())
                        .unwrap_or_default();
                }
                t.album = tag
                    .album()
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                t.genre = tag
                    .genre()
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                t.album_artist = tag
                    .get_string(ItemKey::AlbumArtist)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                t.year = tag.date().map(|d| d.year as u32).unwrap_or(0);
                t.track_no = tag.track().unwrap_or(0);
                if let Some(p) = tag
                    .pictures()
                    .iter()
                    .find(|p| p.pic_type() == lofty::picture::PictureType::CoverFront)
                    .or_else(|| tag.pictures().first())
                {
                    let key = if t.album.is_empty() {
                        t.path.clone()
                    } else {
                        format!(
                            "{}|{}",
                            t.album_artist.to_lowercase(),
                            t.album.to_lowercase()
                        )
                    };
                    t.art = self.save_art(&key, p.data(), p.mime_type());
                }
            }
        }
        if let Some(h) = hint {
            if t.title.is_empty() {
                t.title = h.title.clone();
            }
            if t.artist.is_empty() {
                t.artist = h.artist.clone();
            }
            if t.album.is_empty() {
                t.album = h.album.clone();
            }
        }
        if t.title.is_empty() {
            t.title = g_title;
        }
        if t.artist.is_empty() {
            t.artist = g_artist;
        }
        if t.art.is_empty() {
            // folder.jpg / cover.jpg next to the file
            if let Some(dir) = path.parent() {
                for n in [
                    "cover.jpg",
                    "folder.jpg",
                    "cover.png",
                    "front.jpg",
                    "Cover.jpg",
                    "Folder.jpg",
                ] {
                    let p = dir.join(n);
                    if p.is_file() {
                        t.art = p.to_string_lossy().into_owned();
                        break;
                    }
                }
            }
        }
        t
    }

    /// Add or refresh one file. Unchanged files (same size and mtime) are skipped.
    /// Returns (row, true if inserted or updated).
    pub fn import_file(
        &self,
        path: &Path,
        hint: Option<&Hint>,
        source: &str,
        prefer_tags: bool,
    ) -> Result<(LibTrack, bool)> {
        let path = &clean_path(path);
        let meta = std::fs::metadata(path)?;
        let size = meta.len() as i64;
        let mtime = meta
            .modified()
            .ok()
            .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let key = path.to_string_lossy().into_owned();
        {
            let db = self.db()?;
            let seen: Option<(i64, i64)> = db
                .query_row(
                    "SELECT size, mtime FROM tracks WHERE path = ?1",
                    [&key],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if seen == Some((size, mtime)) {
                drop(db);
                return Ok((
                    self.by_path(&key)?.ok_or_else(|| anyhow!("row vanished"))?,
                    false,
                ));
            }
        }
        playability(path).map_err(|why| anyhow::Error::new(Unplayable(why)))?;
        let t = self.read_file(path, hint, prefer_tags);
        {
            let db = self.db()?;
            db.execute(
                "INSERT INTO tracks (kind, path, title, artist, album, album_artist, genre, year, track_no, dur, art, size, mtime, added, source)
                 VALUES ('file', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(path) DO UPDATE SET title = ?2, artist = ?3, album = ?4, album_artist = ?5,
                    genre = ?6, year = ?7, track_no = ?8, dur = ?9, art = ?10, size = ?11, mtime = ?12",
                params![
                    key, t.title, t.artist, t.album, t.album_artist, t.genre, t.year, t.track_no,
                    t.dur as i64, t.art, size, mtime, now(), source
                ],
            )?;
        }
        Ok((
            self.by_path(&key)?.ok_or_else(|| anyhow!("row vanished"))?,
            true,
        ))
    }

    /// Walk a folder, import every audio file, and drop rows for files under it that no longer exist.
    pub fn scan_dir(
        &self,
        dir: &Path,
        prefer_tags: bool,
        progress: &dyn Fn(usize, usize),
    ) -> Result<ScanReport> {
        if !dir.is_dir() {
            return Err(anyhow!("not a folder: {}", dir.display()));
        }
        let mut rep = ScanReport::default();
        let mut files: Vec<PathBuf> = Vec::new();
        for e in walkdir::WalkDir::new(dir).follow_links(true) {
            match e {
                Ok(e) if e.file_type().is_file() && audio_like(e.path()) => {
                    files.push(e.into_path())
                }
                Ok(_) => {}
                // an unreadable folder or file is reported, not silently dropped
                Err(err) => {
                    let p = err
                        .path()
                        .map(Path::to_path_buf)
                        .unwrap_or_else(|| dir.to_path_buf());
                    rep.note(&p, "failed", format!("couldn't read: {err}"));
                }
            }
        }
        let dir = &clean_path(dir);
        rep.found = files.len();
        let before: HashSet<String> = {
            let db = self.db()?;
            let mut st = db.prepare("SELECT path FROM tracks WHERE kind = 'file'")?;
            let rows = st
                .query_map([], |r| r.get::<_, String>(0))?
                .filter_map(|r| r.ok())
                .collect();
            rows
        };
        let total = files.len();
        let mut seen = HashSet::with_capacity(total);
        for (i, f) in files.iter().enumerate() {
            let key = clean_path(f).to_string_lossy().into_owned();
            let existed = before.contains(&key);
            match self.import_file(f, None, "local", prefer_tags) {
                Ok((_, changed)) => {
                    if !existed {
                        rep.added += 1;
                    } else if changed {
                        rep.updated += 1;
                    }
                    seen.insert(key);
                }
                Err(e) => match e.downcast_ref::<Unplayable>() {
                    Some(u) => rep.note(f, "skipped", u.0.clone()),
                    None => rep.note(f, "failed", e.to_string()),
                },
            }
            if i % 25 == 0 || i + 1 == total {
                progress(i + 1, total);
            }
        }
        let gone: Vec<String> = before
            .iter()
            .filter(|p| {
                Path::new(p).starts_with(dir) && !seen.contains(*p) && !Path::new(p).exists()
            })
            .cloned()
            .collect();
        if !gone.is_empty() {
            let fresh: Vec<&String> = seen.iter().filter(|p| !before.contains(*p)).collect();
            let mut db = self.db()?;
            let tx = db.transaction()?;
            for p in &gone {
                // a file that was renamed or moved keeps its row: likes, plays and playlists
                if let Some(to) = moved_to(&tx, p, &fresh)? {
                    tx.execute("DELETE FROM tracks WHERE path = ?1", [&to])?;
                    tx.execute(
                        "UPDATE tracks SET path = ?2, mtime = 0 WHERE path = ?1",
                        [p, &to],
                    )?;
                    rep.added -= 1;
                    rep.updated += 1;
                    continue;
                }
                rep.removed += tx.execute("DELETE FROM tracks WHERE path = ?1", [p])?;
            }
            tx.commit()?;
            drop(db);
            // mtime = 0 above makes this re-read the tags into the carried-over row
            for p in &fresh {
                if let Ok(Some(_)) = self.by_path(p) {
                    let _ = self.import_file(Path::new(p.as_str()), None, "local", prefer_tags);
                }
            }
        }
        Ok(rep)
    }

    // ---------- playlists ----------

    pub fn playlists(&self) -> Result<Vec<Playlist>> {
        let db = self.db()?;
        let mut st = db.prepare(
            "SELECT id, name, created, updated FROM playlists ORDER BY name COLLATE NOCASE",
        )?;
        let mut out: Vec<Playlist> = st
            .query_map([], |r| {
                Ok(Playlist {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    created: r.get(2)?,
                    updated: r.get(3)?,
                    tracks: vec![],
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut items =
            db.prepare("SELECT track FROM playlist_items WHERE playlist = ?1 ORDER BY pos")?;
        for p in &mut out {
            p.tracks = items
                .query_map([p.id], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
        }
        Ok(out)
    }

    pub fn playlist_create(&self, name: &str, tracks: &[i64]) -> Result<i64> {
        let name = name.trim();
        if name.is_empty() {
            return Err(anyhow!("playlist name is empty"));
        }
        let id = {
            let db = self.db()?;
            db.execute(
                "INSERT INTO playlists (name, created, updated) VALUES (?1, ?2, ?2)",
                params![name, now()],
            )?;
            db.last_insert_rowid()
        };
        self.playlist_set(id, tracks)?;
        Ok(id)
    }

    pub fn playlist_rename(&self, id: i64, name: &str) -> Result<()> {
        let name = name.trim();
        if name.is_empty() {
            return Err(anyhow!("playlist name is empty"));
        }
        self.db()?.execute(
            "UPDATE playlists SET name = ?2, updated = ?3 WHERE id = ?1",
            params![id, name, now()],
        )?;
        Ok(())
    }

    /// Deletes the playlist and, in the same transaction, its claim on offline copies.
    pub fn playlist_delete(&self, id: i64) -> Result<()> {
        let mut db = self.db()?;
        let tx = db.transaction()?;
        tx.execute("DELETE FROM playlists WHERE id = ?1", [id])?;
        tx.execute("DELETE FROM offline_lists WHERE playlist = ?1", [id])?;
        tx.execute(
            "DELETE FROM offline_owners WHERE owner = ?1",
            [format!("pl:{id}")],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Replace the whole track list (covers add, remove and reorder). Unknown ids are dropped.
    pub fn playlist_set(&self, id: i64, tracks: &[i64]) -> Result<()> {
        let mut db = self.db()?;
        let tx = db.transaction()?;
        let exists: i64 =
            tx.query_row("SELECT COUNT(*) FROM playlists WHERE id = ?1", [id], |r| {
                r.get(0)
            })?;
        if exists == 0 {
            return Err(anyhow!("no playlist {id}"));
        }
        tx.execute("DELETE FROM playlist_items WHERE playlist = ?1", [id])?;
        {
            let mut ins = tx.prepare(
                "INSERT INTO playlist_items (playlist, pos, track) SELECT ?1, ?2, id FROM tracks WHERE id = ?3",
            )?;
            for (pos, t) in tracks.iter().enumerate() {
                ins.execute(params![id, pos as i64, t])?;
            }
        }
        tx.execute(
            "UPDATE playlists SET updated = ?2 WHERE id = ?1",
            params![id, now()],
        )?;
        sync_owners(&tx, id)?;
        tx.commit()?;
        Ok(())
    }

    // ---------- offline copies ----------

    /// Marks a playlist for offline listening (or not): its streamed songs become (or stop being)
    /// owners of offline copies. Copies nobody owns any more are collected by `offline_collect`.
    pub fn offline_list_set(&self, id: i64, on: bool) -> Result<()> {
        let mut db = self.db()?;
        let tx = db.transaction()?;
        if on {
            tx.execute(
                "INSERT OR IGNORE INTO offline_lists (playlist) SELECT id FROM playlists WHERE id = ?1",
                [id],
            )?;
        } else {
            tx.execute("DELETE FROM offline_lists WHERE playlist = ?1", [id])?;
        }
        sync_owners(&tx, id)?;
        tx.commit()?;
        Ok(())
    }

    pub fn offline_lists(&self) -> Result<Vec<i64>> {
        let db = self.db()?;
        let mut st = db.prepare("SELECT playlist FROM offline_lists ORDER BY playlist")?;
        let v = st
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        Ok(v)
    }

    /// Keeps one streamed song offline on its own, whatever playlists it is in.
    pub fn offline_keep(&self, track: i64, on: bool) -> Result<()> {
        let db = self.db()?;
        if on {
            db.execute(
                "INSERT OR IGNORE INTO offline_owners (track, owner)
                 SELECT id, 'save' FROM tracks WHERE id = ?1 AND kind = 'yt'",
                [track],
            )?;
        } else {
            db.execute(
                "DELETE FROM offline_owners WHERE track = ?1 AND owner = 'save'",
                [track],
            )?;
        }
        Ok(())
    }

    pub fn offline_owners(&self, track: i64) -> Result<Vec<String>> {
        let db = self.db()?;
        let mut st =
            db.prepare("SELECT owner FROM offline_owners WHERE track = ?1 ORDER BY owner")?;
        let v = st
            .query_map([track], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(v)
    }

    /// Streamed songs someone wants offline.
    pub fn offline_wanted(&self) -> Result<Vec<i64>> {
        let db = self.db()?;
        let mut st = db.prepare(
            "SELECT DISTINCT o.track FROM offline_owners o JOIN tracks t ON t.id = o.track ORDER BY o.track",
        )?;
        let v = st
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        Ok(v)
    }

    pub fn offline_get(&self, track: i64) -> Result<Option<OfflineFile>> {
        Ok(self
            .db()?
            .query_row(
                &format!("SELECT {OFF_COLS} FROM offline_files WHERE track = ?1"),
                [track],
                OfflineFile::from_row,
            )
            .optional()?)
    }

    pub fn offline_put(&self, f: &OfflineFile) -> Result<()> {
        self.db()?.execute(
            "INSERT OR REPLACE INTO offline_files (track, state, path, source, license, title, artist,
                dur, confidence, note, job, checked) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                f.track, f.state, f.path, f.source, f.license, f.title, f.artist, f.dur as i64,
                f.confidence, f.note, f.job as i64, f.checked
            ],
        )?;
        Ok(())
    }

    /// Records the download job of a queued copy (a finished or failed row is left alone).
    pub fn offline_set_job(&self, track: i64, job: u64) -> Result<()> {
        self.db()?.execute(
            "UPDATE offline_files SET job = ?2 WHERE track = ?1 AND state = 'queued'",
            params![track, job as i64],
        )?;
        Ok(())
    }

    /// Removes the rows of offline copies that no owner needs (or whose song is gone) and returns
    /// them, so the caller can delete their files after this commit.
    pub fn offline_collect(&self) -> Result<Vec<OfflineFile>> {
        let mut db = self.db()?;
        let tx = db.transaction()?;
        let gone = {
            let mut st = tx.prepare(&format!(
                "SELECT {OFF_COLS} FROM offline_files f WHERE NOT EXISTS
                   (SELECT 1 FROM offline_owners o JOIN tracks t ON t.id = o.track WHERE o.track = f.track)"
            ))?;
            let v = st
                .query_map([], OfflineFile::from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            v
        };
        for f in &gone {
            tx.execute("DELETE FROM offline_files WHERE track = ?1", [f.track])?;
        }
        tx.execute(
            "DELETE FROM offline_owners WHERE track NOT IN (SELECT id FROM tracks)",
            [],
        )?;
        tx.commit()?;
        Ok(gone)
    }

    /// Offline copy paths still in use, to tell leftovers in the folder apart.
    pub fn offline_paths(&self) -> Result<HashSet<String>> {
        let db = self.db()?;
        let mut st = db.prepare("SELECT path FROM offline_files WHERE path != ''")?;
        let v = st
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<HashSet<String>>>()?;
        Ok(v)
    }

    // ---------- UI state ----------

    pub fn state_get(&self, key: &str) -> Result<Option<String>> {
        let db = self.db()?;
        Ok(db
            .query_row("SELECT v FROM state WHERE k = ?1", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn state_set(&self, key: &str, value: &str) -> Result<()> {
        self.db()?.execute(
            "INSERT INTO state (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2",
            params![key, value],
        )?;
        Ok(())
    }

    /// Forget cached covers; they are re-extracted on the next scan.
    pub fn clear_art(&self) -> Result<u64> {
        let mut freed = 0;
        if let Ok(rd) = std::fs::read_dir(&self.art_dir) {
            for e in rd.flatten() {
                freed += e.metadata().map(|m| m.len()).unwrap_or(0);
                let _ = std::fs::remove_file(e.path());
            }
        }
        let art = self.art_dir.to_string_lossy().into_owned();
        self.db()?.execute(
            "UPDATE tracks SET art = '', mtime = 0 WHERE kind = 'file' AND art LIKE ?1 || '%'",
            [art],
        )?;
        Ok(freed)
    }
}

/// The new path of a vanished file: a file first seen in this scan with the same size and
/// modification time, and the same duration, title and artist.
fn moved_to(tx: &rusqlite::Transaction, old: &str, fresh: &[&String]) -> Result<Option<String>> {
    let key = |p: &str| {
        tx.query_row(
            "SELECT size, mtime, dur, lower(title), lower(artist) FROM tracks WHERE path = ?1",
            [p],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            },
        )
        .optional()
    };
    let Some(k) = key(old)? else { return Ok(None) };
    if k.0 == 0 {
        return Ok(None);
    }
    for p in fresh {
        if key(p)?.as_ref() == Some(&k) {
            return Ok(Some((*p).clone()));
        }
    }
    Ok(None)
}

/// The lyrics stored in the file's own tags (ID3 USLT, MP4, Vorbis comments), timed ones first.
pub fn embedded_lyrics(path: &Path) -> Option<String> {
    let f = lofty::read_from_path(path).ok()?;
    let all = || {
        f.tags().iter().flat_map(|t| {
            [ItemKey::Lyrics, ItemKey::UnsyncLyrics]
                .into_iter()
                .filter_map(|k| t.get_string(k))
        })
    };
    let timed = |s: &&str| {
        s.split('[')
            .skip(1)
            .any(|x| x.starts_with(|c: char| c.is_ascii_digit()) && x.contains(':'))
    };
    all()
        .find(timed)
        .or_else(|| all().find(|s| !s.trim().is_empty()))
        .map(String::from)
}

#[cfg(test)]
mod tests {
    #[test]
    fn paths_follow_a_moved_container_and_nothing_else_does() {
        let lib = Library::memory(std::env::temp_dir()).unwrap();
        lib.db()
            .unwrap()
            .execute_batch(
                "INSERT INTO tracks (id, path, art) VALUES
                   (1, '/c/AAA/Documents/a.mp3', '/c/AAA/Library/art/1.jpg'),
                   (2, '/c/AAAB/b.mp3', '');
                 INSERT INTO tracks (id, kind, path) VALUES (3, 'yt', 'dQw4w9WgXcQ');",
            )
            .unwrap();
        assert_eq!(lib.follow_container("/c/AAA").unwrap(), 0); // first run: only remembered
        assert_eq!(lib.follow_container("/c/AAA").unwrap(), 0);
        assert_eq!(lib.follow_container("/c/BBB").unwrap(), 2);
        let t = lib.get(1).unwrap().unwrap();
        assert_eq!(t.path, "/c/BBB/Documents/a.mp3");
        assert_eq!(t.art, "/c/BBB/Library/art/1.jpg");
        assert_eq!(lib.get(2).unwrap().unwrap().path, "/c/AAAB/b.mp3");
        assert_eq!(lib.get(3).unwrap().unwrap().path, "dQw4w9WgXcQ");
    }

    #[test]
    fn playability_names_the_reason() {
        let d = std::env::temp_dir().join(format!("frost-play-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        // a 44-byte RIFF header announcing MS-ADPCM (format tag 2)
        let mut wav = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x02\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00".to_vec();
        wav.truncate(44);
        std::fs::write(d.join("adpcm.wav"), &wav).unwrap();
        std::fs::write(d.join("junk.mp3"), [7u8; 4000]).unwrap();
        std::fs::write(d.join("song.wma"), b"x").unwrap();
        assert_eq!(wav_format_tag(&d.join("adpcm.wav")), Some(2));
        assert!(playability(&d.join("adpcm.wav"))
            .unwrap_err()
            .starts_with("unsupported codec: WAV format 0x0002"));
        assert!(playability(&d.join("junk.mp3"))
            .unwrap_err()
            .starts_with("damaged"));
        assert!(playability(&d.join("song.wma"))
            .unwrap_err()
            .contains("WMA"));
        assert!(playability(&d.join("nope.flac"))
            .unwrap_err()
            .starts_with("missing"));
        let _ = std::fs::remove_dir_all(&d);
    }

    use super::*;

    fn lib() -> Library {
        Library::memory(std::env::temp_dir().join("frost-test-art")).unwrap()
    }

    #[test]
    fn names_split_into_artist_and_title() {
        assert_eq!(
            guess_from_name(Path::new("C:/m/03 - Daft Punk - One More Time.mp3")).1,
            "One More Time"
        );
        assert_eq!(
            guess_from_name(Path::new("/m/Daft Punk - One More Time.flac")),
            ("Daft Punk".into(), "One More Time".into())
        );
        assert_eq!(
            guess_from_name(Path::new("/m/intro.mp3")),
            ("".into(), "intro".into())
        );
    }

    #[test]
    fn playlists_keep_order_and_drop_unknown_ids() {
        let l = lib();
        let a = l.upsert_remote("aaaaaaaaaaa", "A", "x", 1000, "").unwrap();
        let b = l.upsert_remote("bbbbbbbbbbb", "B", "x", 1000, "").unwrap();
        let id = l.playlist_create("Mix", &[b.id, 999, a.id]).unwrap();
        assert_eq!(l.playlists().unwrap()[0].tracks, vec![b.id, a.id]);
        l.playlist_set(id, &[a.id]).unwrap();
        assert_eq!(l.playlists().unwrap()[0].tracks, vec![a.id]);
        l.remove(&[a.id]).unwrap();
        assert!(l.playlists().unwrap()[0].tracks.is_empty());
        assert!(l.playlist_create("  ", &[]).is_err());
    }

    #[test]
    fn favorites_plays_and_state_persist() {
        let l = lib();
        let a = l.upsert_remote("aaaaaaaaaaa", "A", "x", 1000, "").unwrap();
        l.set_fav(a.id, true).unwrap();
        l.played(a.id).unwrap();
        let got = l.get(a.id).unwrap().unwrap();
        assert!(got.fav && got.plays == 1 && got.last_played > 0);
        l.state_set("k", "1").unwrap();
        l.state_set("k", "2").unwrap();
        assert_eq!(l.state_get("k").unwrap().as_deref(), Some("2"));
    }

    /// A real (silent) MP3: `frames` MPEG-1 Layer III frames, 128 kbps, 44.1 kHz. The scanner
    /// rejects files it can't parse, so the scan tests need audio it can read.
    fn mp3(frames: usize) -> Vec<u8> {
        let mut v = Vec::with_capacity(frames * 417);
        for _ in 0..frames {
            v.extend_from_slice(&[0xFF, 0xFB, 0x90, 0x64]);
            v.resize(v.len() + 413, 0);
        }
        v
    }

    #[test]
    fn scanning_imports_files_and_forgets_deleted_ones() {
        let dir = std::env::temp_dir().join(format!("frost-scan-{}", now()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Artist - Song.mp3"), mp3(20)).unwrap();
        std::fs::write(dir.join("notes.txt"), b"skip").unwrap();
        let l = lib();
        let r = l.scan_dir(&dir, true, &|_, _| {}).unwrap();
        assert_eq!((r.found, r.added), (1, 1));
        let t = &l.all().unwrap()[0];
        assert_eq!((t.title.as_str(), t.artist.as_str()), ("Song", "Artist"));
        assert_eq!(l.scan_dir(&dir, true, &|_, _| {}).unwrap().added, 0);
        std::fs::remove_file(dir.join("Artist - Song.mp3")).unwrap();
        assert_eq!(l.scan_dir(&dir, true, &|_, _| {}).unwrap().removed, 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_renamed_or_moved_file_keeps_its_likes_plays_and_playlists() {
        let dir = std::env::temp_dir().join(format!("frost-move-{}", now()));
        std::fs::create_dir_all(dir.join("old")).unwrap();
        std::fs::write(dir.join("old").join("Band - Tune.mp3"), mp3(30)).unwrap();
        std::fs::write(dir.join("Other - Song.mp3"), mp3(40)).unwrap();
        let l = lib();
        l.scan_dir(&dir, true, &|_, _| {}).unwrap();
        let t = l
            .all()
            .unwrap()
            .into_iter()
            .find(|t| t.title == "Tune")
            .unwrap();
        l.set_fav(t.id, true).unwrap();
        l.played(t.id).unwrap();
        let pl = l.playlist_create("Keep", &[t.id]).unwrap();
        std::fs::create_dir_all(dir.join("new").join("deeper")).unwrap();
        std::fs::rename(
            dir.join("old").join("Band - Tune.mp3"),
            dir.join("new").join("deeper").join("Band - Tune.mp3"),
        )
        .unwrap();
        let r = l.scan_dir(&dir, true, &|_, _| {}).unwrap();
        assert_eq!((r.added, r.removed), (0, 0), "{r:?}");
        let all = l.all().unwrap();
        assert_eq!(all.len(), 2);
        let moved = l.get(t.id).unwrap().unwrap();
        assert!(moved.path.contains("deeper") && moved.fav && moved.plays == 1);
        assert_eq!(
            l.playlists()
                .unwrap()
                .iter()
                .find(|p| p.id == pl)
                .unwrap()
                .tracks,
            vec![t.id]
        );
        // a file that is really gone still leaves the library (and only its row)
        std::fs::remove_file(dir.join("Other - Song.mp3")).unwrap();
        assert_eq!(l.scan_dir(&dir, true, &|_, _| {}).unwrap().removed, 1);
        assert!(dir
            .join("new")
            .join("deeper")
            .join("Band - Tune.mp3")
            .exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rescanning_keeps_playlists_and_nested_folders() {
        let dir = std::env::temp_dir().join(format!("frost-nest-{}", now()));
        for (sub, f) in [
            ("A/One", "A - 1.mp3"),
            ("A/Two", "A - 2.mp3"),
            ("B", "B - 3.mp3"),
        ] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
            std::fs::write(dir.join(sub).join(f), mp3(10 + f.len())).unwrap();
        }
        let l = lib();
        assert_eq!(l.scan_dir(&dir, true, &|_, _| {}).unwrap().added, 3);
        let ids: Vec<i64> = l.all().unwrap().iter().map(|t| t.id).collect();
        l.playlist_create("All", &ids).unwrap();
        let again = l.scan_dir(&dir, true, &|_, _| {}).unwrap();
        assert_eq!((again.added, again.removed), (0, 0));
        assert_eq!(l.playlists().unwrap()[0].tracks.len(), 3);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_damaged_library_file_is_set_aside_not_deleted() {
        let dir = std::env::temp_dir().join(format!("frost-bad-{}", now()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("frost-library.sqlite");
        std::fs::write(&db, b"this is not a database at all, just junk bytes......").unwrap();
        let (l, aside) = Library::open_or_recover(&db, dir.join("art")).unwrap();
        let aside = aside.expect("moved aside");
        assert!(aside.exists());
        assert_eq!(std::fs::read(&aside).unwrap()[..7], *b"this is");
        l.state_set("k", "v").unwrap();
        drop(l);
        // a healthy file opens untouched
        let (l, aside2) = Library::open_or_recover(&db, dir.join("art")).unwrap();
        assert!(aside2.is_none());
        assert_eq!(l.state_get("k").unwrap().as_deref(), Some("v"));
        drop(l);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn one_file_spelled_two_ways_is_one_row() {
        let dir = std::env::temp_dir().join(format!("frost-norm-{}", now()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("a.mp3"), mp3(10)).unwrap();
        let l = lib();
        l.scan_dir(&dir, true, &|_, _| {}).unwrap();
        let odd = format!(
            "{}/sub/../sub/./a.mp3",
            dir.to_string_lossy().replace('\\', "/")
        );
        let (t, _) = l.import_file(Path::new(&odd), None, "local", true).unwrap();
        assert_eq!(l.all().unwrap().len(), 1, "{}", t.path);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn duplicates_group_same_song_within_two_seconds() {
        let l = lib();
        {
            let db = l.db().unwrap();
            for (p, d) in [
                ("/a.mp3", 200_000),
                ("/b.mp3", 201_500),
                ("/c.mp3", 260_000),
            ] {
                db.execute(
                    "INSERT INTO tracks (path, title, artist, dur) VALUES (?1, 'Song', 'Band', ?2)",
                    params![p, d],
                )
                .unwrap();
            }
        }
        let d = l.duplicates().unwrap();
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].len(), 2);
        assert!(l.has_song("song ", "BAND").unwrap());
    }

    #[test]
    fn offline_copies_live_until_their_last_owner_goes() {
        let l = lib();
        let a = l
            .upsert_remote("aaaaaaaaaaa", "One", "Band", 1000, "")
            .unwrap();
        let b = l
            .upsert_remote("bbbbbbbbbbb", "Two", "Band", 1000, "")
            .unwrap();
        let p1 = l.playlist_create("P1", &[]).unwrap();
        let p2 = l.playlist_create("P2", &[]).unwrap();
        l.playlist_set(p1, &[a.id, b.id]).unwrap();
        l.playlist_set(p2, &[a.id]).unwrap();
        l.offline_list_set(p1, true).unwrap();
        l.offline_list_set(p2, true).unwrap();
        for t in [a.id, b.id] {
            l.offline_put(&OfflineFile {
                track: t,
                state: "done".into(),
                path: format!("/off/{t}.mp3"),
                ..Default::default()
            })
            .unwrap();
        }
        assert_eq!(
            l.offline_owners(a.id).unwrap(),
            vec![format!("pl:{p1}"), format!("pl:{p2}")]
        );
        // removing the song from P1 keeps it: P2 still needs it; b loses its only owner
        l.playlist_set(p1, &[]).unwrap();
        let gone = l.offline_collect().unwrap();
        assert_eq!(gone.iter().map(|f| f.track).collect::<Vec<_>>(), vec![b.id]);
        assert!(l.offline_get(a.id).unwrap().is_some());
        // kept on its own, it survives its last playlist too
        l.offline_keep(a.id, true).unwrap();
        l.playlist_delete(p2).unwrap();
        assert!(l.offline_collect().unwrap().is_empty());
        l.offline_keep(a.id, false).unwrap();
        assert_eq!(l.offline_collect().unwrap().len(), 1);
        // a playlist not marked offline owns nothing; removing a song from the library drops its claims
        l.offline_list_set(p1, false).unwrap();
        l.playlist_set(p1, &[a.id]).unwrap();
        assert!(l.offline_owners(a.id).unwrap().is_empty());
        l.offline_list_set(p1, true).unwrap();
        l.offline_put(&OfflineFile {
            track: a.id,
            state: "done".into(),
            path: "/off/a.mp3".into(),
            ..Default::default()
        })
        .unwrap();
        l.remove(&[a.id]).unwrap();
        assert_eq!(l.offline_collect().unwrap().len(), 1);
    }

    #[test]
    fn stream_vids_covers_streamed_rows_and_their_replacements_only() {
        let l = lib();
        let a = l
            .upsert_remote("aaaaaaaaaaa", "One", "Band", 1000, "")
            .unwrap();
        l.upsert_remote("bbbbbbbbbbb", "Two", "Band", 1000, "")
            .unwrap();
        l.put_source(&Source {
            orig: "aaaaaaaaaaa".into(),
            state: "replaced".into(),
            vid: "ccccccccccc".into(),
            ..Default::default()
        })
        .unwrap();
        let v = l.stream_vids().unwrap();
        assert!(["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"]
            .iter()
            .all(|x| v.contains(*x)));
        assert_eq!(v.len(), 3);
        l.remove(&[a.id]).unwrap();
        let v = l.stream_vids().unwrap();
        assert!(
            !v.contains("aaaaaaaaaaa") && !v.contains("ccccccccccc") && v.contains("bbbbbbbbbbb")
        );
    }

    #[test]
    fn lyrics_in_the_tags_are_found_timed_ones_first() {
        use lofty::tag::{Tag, TagType};
        let dir = std::env::temp_dir().join(format!("frost-lyr-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.mp3");
        std::fs::write(&p, mp3(60)).unwrap();
        assert_eq!(embedded_lyrics(&p), None);
        let write = |text: &str| {
            let mut t = Tag::new(TagType::Id3v2);
            t.insert_text(ItemKey::UnsyncLyrics, text.into());
            t.save_to_path(&p, lofty::config::WriteOptions::default())
                .unwrap();
        };
        write("[Chorus]\nplain words");
        assert_eq!(
            embedded_lyrics(&p).as_deref(),
            Some("[Chorus]\nplain words")
        );
        write("[00:01.00] timed");
        assert_eq!(embedded_lyrics(&p).as_deref(), Some("[00:01.00] timed"));
        assert_eq!(embedded_lyrics(&dir.join("missing.mp3")), None);
        std::fs::remove_dir_all(&dir).ok();
    }
}
