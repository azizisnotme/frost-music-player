//! Download manager for openly licensed audio from the Internet Archive.
//! Only items that carry a license URL are offered, and only archive.org download URLs are fetched.

use crate::library::{now, Hint, Library};
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const IA: &str = "https://archive.org";
const DL_PREFIX: &str = "https://archive.org/download/";
/// Preferred formats, best first. One format per item is offered.
const FORMATS: &[&str] = &[
    "VBR MP3",
    "MP3",
    "320Kbps MP3",
    "256Kbps MP3",
    "128Kbps MP3",
    "Flac",
    "Ogg Vorbis",
    "64Kbps MP3",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DlItem {
    pub id: String,
    pub title: String,
    pub creator: String,
    pub license: String,
    pub year: String,
    pub thumb: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct DlTrack {
    pub url: String,
    pub file: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub dur: u64,
    pub size: u64,
    pub format: String,
    pub license: String,
    pub item: String,
    pub thumb: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Job {
    pub id: u64,
    pub track: DlTrack,
    pub dest: String,
    /// final path once finished
    pub file: String,
    /// queued | downloading | paused | done | failed | canceled
    pub state: String,
    pub got: u64,
    pub total: u64,
    pub error: String,
    pub created: i64,
    pub finished: i64,
    pub lib_id: i64,
    /// set for an offline copy of a streamed song (that song's library id): the file goes to
    /// Frost's offline folder and is not added to the library as a song of its own
    #[serde(default)]
    pub offline_for: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DupCheck {
    pub in_library: bool,
    pub file_exists: bool,
    pub queued: bool,
}

fn s(v: &Value) -> String {
    match v {
        Value::String(x) => x.trim().to_string(),
        Value::Array(a) => a
            .iter()
            .map(s)
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

/// "123.4" or "2:03" or "1:02:03" → milliseconds
pub fn parse_length(raw: &str) -> u64 {
    let raw = raw.trim();
    if raw.contains(':') {
        raw.split(':').fold(0.0, |acc, p| {
            acc * 60.0 + p.trim().parse::<f64>().unwrap_or(0.0)
        }) as u64
            * 1000
    } else {
        (raw.parse::<f64>().unwrap_or(0.0) * 1000.0) as u64
    }
}

fn enc(q: &str) -> String {
    let mut out = String::new();
    for b in q.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// A Windows-safe file name: `Artist - Title.ext`.
pub fn file_name(t: &DlTrack) -> String {
    let ext = Path::new(&t.file)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("mp3")
        .to_ascii_lowercase();
    let base = if t.artist.is_empty() {
        t.title.clone()
    } else {
        format!("{} - {}", t.artist, t.title)
    };
    let mut clean: String = base
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    clean = clean
        .trim()
        .trim_end_matches(['.', ' '])
        .chars()
        .take(150)
        .collect();
    if clean.is_empty() {
        clean = "track".into();
    }
    let upper = clean.to_ascii_uppercase();
    if ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "LPT1", "LPT2"].contains(&upper.as_str()) {
        clean.push('_');
    }
    format!("{clean}.{ext}")
}

/// `name.ext`, or `name (2).ext` and so on: never an existing file.
pub fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("track");
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
    (2..10_000)
        .map(|n| dir.join(format!("{stem} ({n}).{ext}")))
        .find(|c| !c.exists())
        .unwrap_or_else(|| dir.join(format!("{stem} ({}).{ext}", now())))
}

pub async fn search(http: &reqwest::Client, query: &str) -> Result<Vec<DlItem>> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(vec![]);
    }
    let full = format!("({q}) AND mediatype:(audio) AND licenseurl:*");
    let url = format!(
        "{IA}/advancedsearch.php?q={}&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=licenseurl&fl[]=year&rows=40&page=1&output=json",
        enc(&full)
    );
    let v: Value = http
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let docs = v["response"]["docs"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    Ok(docs
        .iter()
        .filter_map(|d| {
            let id = s(&d["identifier"]);
            let license = s(&d["licenseurl"]);
            (!id.is_empty() && crate::offline::open_license(&license)).then(|| DlItem {
                thumb: format!("{IA}/services/img/{id}"),
                title: s(&d["title"]),
                creator: s(&d["creator"]),
                year: s(&d["year"]),
                license,
                id,
            })
        })
        .collect())
}

pub fn parse_item(id: &str, v: &Value) -> Result<Vec<DlTrack>> {
    let meta = &v["metadata"];
    let license = s(&meta["licenseurl"]);
    if !crate::offline::open_license(&license) {
        return Err(anyhow!(
            "this item has no Creative Commons or public-domain license, so it is not offered for download"
        ));
    }
    let album = s(&meta["title"]);
    let creator = s(&meta["creator"]);
    let files = v["files"].as_array().cloned().unwrap_or_default();
    let Some(fmt) = FORMATS
        .iter()
        .find(|f| files.iter().any(|x| s(&x["format"]) == **f))
    else {
        return Ok(vec![]);
    };
    let mut out: Vec<(u32, DlTrack)> = files
        .iter()
        .filter(|x| s(&x["format"]) == *fmt)
        .filter_map(|x| {
            let name = s(&x["name"]);
            if name.is_empty() || name.contains("..") {
                return None;
            }
            let stem = Path::new(&name)
                .file_stem()
                .and_then(|n| n.to_str())
                .unwrap_or(&name)
                .to_string();
            let title = Some(s(&x["title"]))
                .filter(|t| !t.is_empty())
                .unwrap_or(stem);
            let artist = [s(&x["artist"]), s(&x["creator"]), creator.clone()]
                .into_iter()
                .find(|a| !a.is_empty())
                .unwrap_or_default();
            let track_no: u32 = s(&x["track"])
                .split('/')
                .next()
                .unwrap_or("")
                .trim()
                .parse()
                .unwrap_or(u32::MAX);
            let path: String = name.split('/').map(enc).collect::<Vec<_>>().join("/");
            Some((
                track_no,
                DlTrack {
                    url: format!("{DL_PREFIX}{}/{path}", enc(id)),
                    file: name.rsplit('/').next().unwrap_or(&name).to_string(),
                    album: Some(s(&x["album"]))
                        .filter(|a| !a.is_empty())
                        .unwrap_or_else(|| album.clone()),
                    dur: parse_length(&s(&x["length"])),
                    size: s(&x["size"]).parse().unwrap_or(0),
                    format: fmt.to_string(),
                    license: license.clone(),
                    item: id.to_string(),
                    thumb: format!("{IA}/services/img/{id}"),
                    title,
                    artist,
                },
            ))
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.file.cmp(&b.1.file)));
    Ok(out.into_iter().map(|x| x.1).take(500).collect())
}

pub async fn item(http: &reqwest::Client, id: &str) -> Result<Vec<DlTrack>> {
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    {
        return Err(anyhow!("bad item id"));
    }
    let v: Value = http
        .get(format!("{IA}/metadata/{id}"))
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    parse_item(id, &v)
}

const RUN: u8 = 0;
const PAUSE: u8 = 1;
const CANCEL: u8 = 2;

type Emit = Arc<dyn Fn(&Job) + Send + Sync>;

pub struct Downloads {
    http: reqwest::Client,
    lib: Arc<Library>,
    jobs: Mutex<Vec<Job>>,
    ctl: Mutex<HashMap<u64, Arc<AtomicU8>>>,
    limit: AtomicUsize,
    emit: Emit,
    /// Jobs are spawned here: commands that enqueue may run on a thread without a runtime.
    rt: tokio::runtime::Handle,
}

fn part_of(job: &Job) -> PathBuf {
    Path::new(&job.dest).join(format!("{}.part", file_name(&job.track)))
}

impl Downloads {
    pub fn new(
        http: reqwest::Client,
        lib: Arc<Library>,
        emit: Emit,
        rt: tokio::runtime::Handle,
    ) -> Arc<Self> {
        let mut jobs: Vec<Job> = lib
            .state_get("downloads")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        for j in &mut jobs {
            if j.state == "downloading" || j.state == "queued" {
                j.state = "paused".into();
            }
        }
        Arc::new(Downloads {
            http,
            lib,
            jobs: Mutex::new(jobs),
            ctl: Mutex::new(HashMap::new()),
            limit: AtomicUsize::new(2),
            emit,
            rt,
        })
    }

    pub fn list(&self) -> Vec<Job> {
        self.jobs.lock().map(|j| j.clone()).unwrap_or_default()
    }

    fn save(&self) {
        if let Ok(j) = self.jobs.lock() {
            if let Ok(s) = serde_json::to_string(&*j) {
                let _ = self.lib.state_set("downloads", &s);
            }
        }
    }

    fn update<F: FnOnce(&mut Job)>(&self, id: u64, f: F) -> Option<Job> {
        let out = {
            let mut jobs = self.jobs.lock().ok()?;
            let j = jobs.iter_mut().find(|j| j.id == id)?;
            f(j);
            j.clone()
        };
        (self.emit)(&out);
        Some(out)
    }

    pub fn set_limit(self: &Arc<Self>, n: usize) {
        self.limit.store(n.clamp(1, 6), Ordering::SeqCst);
        self.pump();
    }

    pub fn check(&self, t: &DlTrack, dest: &str) -> DupCheck {
        DupCheck {
            in_library: self.lib.has_song(&t.title, &t.artist).unwrap_or(false),
            file_exists: Path::new(dest).join(file_name(t)).exists(),
            queued: self.list().iter().any(|j| {
                j.track.url == t.url && !matches!(j.state.as_str(), "failed" | "canceled")
            }),
        }
    }

    pub fn enqueue(self: &Arc<Self>, track: DlTrack, dest: &str) -> Result<Job> {
        self.enqueue_for(track, dest, 0)
    }

    /// An offline copy for streamed song `for_track`, saved in `dest` (Frost's offline folder).
    pub fn enqueue_offline(
        self: &Arc<Self>,
        track: DlTrack,
        dest: &str,
        for_track: i64,
    ) -> Result<Job> {
        self.enqueue_for(track, dest, for_track)
    }

    fn enqueue_for(self: &Arc<Self>, track: DlTrack, dest: &str, offline_for: i64) -> Result<Job> {
        if !track.url.starts_with(DL_PREFIX) {
            return Err(anyhow!("only archive.org downloads are supported"));
        }
        if !crate::offline::open_license(&track.license) {
            return Err(anyhow!(
                "this track has no Creative Commons or public-domain license"
            ));
        }
        let dir = Path::new(dest);
        std::fs::create_dir_all(dir).map_err(|e| anyhow!("cannot use {dest}: {e}"))?;
        let job = {
            let mut jobs = self.jobs.lock().map_err(|_| anyhow!("lock"))?;
            let id = jobs.iter().map(|j| j.id).max().unwrap_or(0) + 1;
            let job = Job {
                id,
                total: track.size,
                track,
                dest: dest.to_string(),
                file: String::new(),
                state: "queued".into(),
                got: 0,
                error: String::new(),
                created: now(),
                finished: 0,
                lib_id: 0,
                offline_for,
            };
            jobs.insert(0, job.clone());
            job
        };
        (self.emit)(&job);
        self.save();
        self.pump();
        Ok(job)
    }

    pub fn pause(self: &Arc<Self>, id: u64) {
        if let Some(c) = self.ctl.lock().ok().and_then(|c| c.get(&id).cloned()) {
            c.store(PAUSE, Ordering::SeqCst);
        } else {
            self.update(id, |j| {
                if j.state == "queued" {
                    j.state = "paused".into()
                }
            });
            self.save();
        }
    }

    pub fn resume(self: &Arc<Self>, id: u64) {
        self.update(id, |j| {
            if matches!(j.state.as_str(), "paused" | "failed" | "canceled") {
                j.state = "queued".into();
                j.error.clear();
            }
        });
        self.save();
        self.pump();
    }

    pub fn cancel(self: &Arc<Self>, id: u64) {
        if let Some(c) = self.ctl.lock().ok().and_then(|c| c.get(&id).cloned()) {
            c.store(CANCEL, Ordering::SeqCst);
            return;
        }
        if let Some(j) = self.update(id, |j| {
            if matches!(j.state.as_str(), "queued" | "paused" | "failed") {
                j.state = "canceled".into();
                j.got = 0;
            }
        }) {
            if j.state == "canceled" {
                let _ = std::fs::remove_file(part_of(&j));
            }
        }
        self.save();
    }

    /// Drop finished, failed and canceled entries from the history. Files stay on disk.
    pub fn clear(&self, id: Option<u64>) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.retain(|j| {
                let idle = matches!(j.state.as_str(), "done" | "failed" | "canceled");
                !(idle && id.is_none_or(|x| x == j.id))
            });
        }
        self.save();
    }

    fn pump(self: &Arc<Self>) {
        let start: Vec<u64> = {
            let Ok(mut jobs) = self.jobs.lock() else {
                return;
            };
            let running = jobs.iter().filter(|j| j.state == "downloading").count();
            let room = self.limit.load(Ordering::SeqCst).saturating_sub(running);
            let mut picked = vec![];
            for j in jobs
                .iter_mut()
                .rev()
                .filter(|j| j.state == "queued")
                .take(room)
            {
                j.state = "downloading".into();
                picked.push(j.id);
            }
            picked
        };
        for id in start {
            let flag = Arc::new(AtomicU8::new(RUN));
            if let Ok(mut c) = self.ctl.lock() {
                c.insert(id, flag.clone());
            }
            if let Some(j) = self.update(id, |_| {}) {
                let me = self.clone();
                self.rt.spawn(async move {
                    let res = me.run(&j, &flag).await;
                    me.finish(j, res, flag.load(Ordering::SeqCst));
                });
            }
        }
    }

    async fn run(&self, job: &Job, flag: &AtomicU8) -> Result<Option<PathBuf>> {
        let part = part_of(job);
        let mut have = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        let mut rq = self.http.get(&job.track.url);
        if have > 0 {
            rq = rq.header("Range", format!("bytes={have}-"));
        }
        let mut resp = rq.send().await?;
        if resp.status().as_u16() == 416 {
            // the part file is already complete
        } else {
            let resp_ok = resp.status().is_success();
            if !resp_ok {
                return Err(anyhow!("server said {}", resp.status()));
            }
            let partial = resp.status().as_u16() == 206;
            if !partial {
                have = 0;
            }
            let total = have + resp.content_length().unwrap_or(0);
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(partial)
                .truncate(!partial)
                .open(&part)?;
            let mut last = Instant::now();
            self.update(job.id, |j| {
                j.got = have;
                j.total = total.max(j.total);
            });
            while let Some(chunk) = resp.chunk().await? {
                if flag.load(Ordering::SeqCst) != RUN {
                    f.flush()?;
                    return Ok(None);
                }
                f.write_all(&chunk)?;
                have += chunk.len() as u64;
                if last.elapsed() > Duration::from_millis(300) {
                    last = Instant::now();
                    self.update(job.id, |j| j.got = have);
                }
            }
            f.flush()?;
            if total > 0 && have < total {
                return Err(anyhow!("connection closed early ({have} of {total} bytes)"));
            }
        }
        let fin = unique_path(
            &crate::library::clean_path(Path::new(&job.dest)),
            &file_name(&job.track),
        );
        std::fs::rename(&part, &fin)?;
        Ok(Some(fin))
    }

    fn finish(self: &Arc<Self>, job: Job, res: Result<Option<PathBuf>>, flag: u8) {
        if let Ok(mut c) = self.ctl.lock() {
            c.remove(&job.id);
        }
        if job.offline_for > 0 {
            self.finish_offline(&job, &res, flag);
        }
        match res {
            Ok(Some(path)) if job.offline_for > 0 => {
                self.update(job.id, |j| {
                    j.state = "done".into();
                    j.file = path.to_string_lossy().into_owned();
                    j.got = j.total.max(j.got);
                    j.finished = now();
                });
            }
            Ok(Some(path)) => {
                // the source's title and artist beat embedded tags, which are often junk on archive uploads
                let hint = Hint {
                    title: job.track.title.clone(),
                    artist: job.track.artist.clone(),
                    album: job.track.album.clone(),
                };
                let lib_id = self
                    .lib
                    .import_file(&path, Some(&hint), "download", false)
                    .map(|(t, _)| t.id)
                    .unwrap_or(0);
                self.update(job.id, |j| {
                    j.state = "done".into();
                    j.file = path.to_string_lossy().into_owned();
                    j.got = j.total.max(j.got);
                    j.finished = now();
                    j.lib_id = lib_id;
                });
            }
            Ok(None) if flag == CANCEL => {
                let _ = std::fs::remove_file(part_of(&job));
                self.update(job.id, |j| {
                    j.state = "canceled".into();
                    j.got = 0;
                });
            }
            Ok(None) => {
                self.update(job.id, |j| j.state = "paused".into());
            }
            Err(e) => {
                crate::log::line("download", &format!("{} FAILED: {e}", job.track.url));
                self.update(job.id, |j| {
                    j.state = "failed".into();
                    j.error = e.to_string();
                });
            }
        }
        self.save();
        self.pump();
    }

    /// Records the outcome on the streamed song's offline row. A copy that finished after its last
    /// owner went (the row was collected meanwhile) is deleted at once.
    fn finish_offline(&self, job: &Job, res: &Result<Option<PathBuf>>, flag: u8) {
        let Ok(Some(mut row)) = self.lib.offline_get(job.offline_for) else {
            if let Ok(Some(p)) = res {
                let _ = std::fs::remove_file(p);
            }
            return;
        };
        // a newer search replaced this copy (the row's job is 0 only until the job id is recorded)
        if row.job != 0 && row.job != job.id {
            return;
        }
        match res {
            Ok(Some(p)) => {
                row.state = "done".into();
                row.path = p.to_string_lossy().into_owned();
                row.note.clear();
            }
            Ok(None) if flag == CANCEL => {
                row.state = "failed".into();
                row.note = "download canceled".into();
            }
            Ok(None) => return,
            Err(e) => {
                row.state = "failed".into();
                row.note = e.to_string();
            }
        }
        let _ = self.lib.offline_put(&row);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lengths_parse_in_both_styles() {
        assert_eq!(parse_length("123.5"), 123_500);
        assert_eq!(parse_length("2:03"), 123_000);
        assert_eq!(parse_length("1:00:00"), 3_600_000);
        assert_eq!(parse_length(""), 0);
    }

    #[test]
    fn file_names_are_windows_safe_and_never_collide() {
        let t = DlTrack {
            file: "x.MP3".into(),
            title: "What? A/B".into(),
            artist: "Band:".into(),
            ..Default::default()
        };
        assert_eq!(file_name(&t), "Band_ - What_ A_B.mp3");
        let dir = std::env::temp_dir().join(format!("frost-dl-{}", now()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.mp3"), b"1").unwrap();
        assert_eq!(unique_path(&dir, "a.mp3"), dir.join("a (2).mp3"));
        assert_eq!(unique_path(&dir, "b.mp3"), dir.join("b.mp3"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn items_pick_one_format_and_require_a_license() {
        let v: Value = serde_json::json!({
            "metadata": {"title": "Live 1977", "creator": "Band", "licenseurl": "http://creativecommons.org/licenses/by/3.0/"},
            "files": [
                {"name": "02 b.mp3", "format": "VBR MP3", "title": "B", "track": "2", "length": "61.2", "size": "100"},
                {"name": "01 a.mp3", "format": "VBR MP3", "title": "A", "track": "1/9", "length": "1:00"},
                {"name": "01 a.flac", "format": "Flac"},
                {"name": "cover.jpg", "format": "JPEG"}
            ]
        });
        let t = parse_item("live1977", &v).unwrap();
        assert_eq!(t.len(), 2);
        assert_eq!(t[0].title, "A");
        assert_eq!(t[0].url, "https://archive.org/download/live1977/01%20a.mp3");
        assert_eq!(
            (
                t[1].dur,
                t[1].size,
                t[1].album.as_str(),
                t[1].artist.as_str()
            ),
            (61_200, 100, "Live 1977", "Band")
        );
        let mut bare = v.clone();
        bare["metadata"]["licenseurl"] = Value::Null;
        assert!(parse_item("live1977", &bare).is_err());
    }
}
