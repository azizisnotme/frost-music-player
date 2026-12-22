use crate::breaker::Breakers;
use crate::cache::Cache;
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::ffi::OsStr;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};

const URL_TTL: i64 = 3 * 3600;
const UPDATE_TTL: i64 = 24 * 3600;
// Opus (itag 251, ~160 kb/s VBR) sounds clearly better than the 128 kb/s AAC (140) YouTube also serves;
// AAC stays as the fallback. The blob cache records the real MIME type, so either plays.
const FORMAT: &str = "251/bestaudio[acodec=opus]/140/bestaudio[ext=m4a]/bestaudio";
const BREAKER: &str = "yt-dlp";
/// Searches count failures on their own: a run of failed searches never stops songs from resolving
/// (playback, autoplay's matches), which share nothing with them but the yt-dlp binary.
const SEARCH_BREAKER: &str = "yt-dlp-search";
const POOL: usize = 5;
const BACKLOG: usize = 40;
const RIDE: Duration = Duration::from_secs(12);
const MISS_TTL: i64 = 600;
const PATIENCE: Duration = Duration::from_secs(30);
const EXTRACT: [&str; 13] = [
    "-f",
    FORMAT,
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--socket-timeout",
    "10",
    "--retries",
    "1",
    "--extractor-args",
    "youtube:skip=hls",
    "--ignore-errors",
    "--no-call-home",
];
const ROW: &str = "%(id)s\t%(url)s\t%(ext)s\t%(duration)s\t%(abr)s";

#[cfg(windows)]
fn quiet(c: &mut Command) {
    use std::os::windows::process::CommandExt;
    c.creation_flags(0x0800_0000);
}

#[cfg(not(windows))]
fn quiet(_c: &mut Command) {}

fn command(bin: &Path) -> Command {
    let mut c = Command::new(bin);
    c.stdin(Stdio::null());
    quiet(&mut c);
    c
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Stream {
    pub url: String,
    pub mime: String,
    pub dur: f64,
    pub abr: f64,
}

pub fn valid_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn mime_for(ext: &str) -> &'static str {
    match ext {
        "m4a" | "mp4" | "aac" => "audio/mp4",
        "webm" | "opus" => "audio/webm",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

fn exe_name() -> &'static str {
    if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    }
}

fn runnable(path: &Path) -> bool {
    command(path)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn make_executable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(md) = std::fs::metadata(path) {
        let mut perm = md.permissions();
        perm.set_mode(perm.mode() | 0o755);
        let _ = std::fs::set_permissions(path, perm);
    }
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) {}

// Frost keeps its own yt-dlp in its data folder, so nobody installs Python, yt-dlp or touches PATH.
// On Windows it is the official folder build (yt-dlp_win.zip): it starts ~0.75 s faster per call than
// the single-file exe, which unpacks itself to a temp folder every time it runs.
#[cfg(windows)]
const ASSET: &str = "yt-dlp_win.zip";
#[cfg(target_os = "macos")]
const ASSET: &str = "yt-dlp_macos";
#[cfg(all(not(windows), not(target_os = "macos")))]
const ASSET: &str = "yt-dlp_linux";
const RELEASES: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

/// yt-dlp has no Android or iPhone build: phones never download it and use rustypipe instead.
const ON_PHONE: bool = cfg!(any(target_os = "android", target_os = "ios"));
#[cfg(feature = "native-youtube")]
use crate::phone_yt as native;
#[cfg(not(feature = "native-youtube"))]
mod native {
    pub fn stream(_: &str) -> anyhow::Result<super::Stream> {
        Err(anyhow::anyhow!(super::PHONE_NO_ENGINE))
    }
    pub fn search(_: &str, _: usize) -> anyhow::Result<Vec<crate::model::Track>> {
        Err(anyhow::anyhow!(super::PHONE_NO_ENGINE))
    }
}
const PHONE_NO_ENGINE: &str =
    "YouTube songs can't play on phones yet; your own files and downloads still play";

fn private_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("bin").join("yt-dlp")
}

pub fn private_exe(data_dir: &Path) -> PathBuf {
    private_dir(data_dir).join(exe_name())
}

/// The single-file copy earlier versions kept; used until the folder build is in place.
fn legacy_exe(data_dir: &Path) -> PathBuf {
    data_dir.join("bin").join(exe_name())
}

/// Frost's own copy if it exists and runs. A damaged copy is ignored, so it gets provisioned again.
pub fn locate(data_dir: &Path) -> Option<PathBuf> {
    [private_exe(data_dir), legacy_exe(data_dir)]
        .into_iter()
        .find(|p| p.is_file() && runnable(p))
}

/// SHA-256 of `name` from yt-dlp's published SHA2-256SUMS file.
pub fn checksum_for(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|l| {
        let mut it = l.split_whitespace();
        let hash = it.next()?;
        let file = it.next()?.trim_start_matches('*');
        (file == name && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| hash.to_ascii_lowercase())
    })
}

/// Downloads the official yt-dlp build, checks it against the release's SHA-256 list, unpacks it
/// next to the old copy and swaps it in only once it runs. Returns the new executable.
fn fetch_ytdlp(data_dir: &Path) -> Result<PathBuf> {
    use sha2::{Digest, Sha256};
    let http = reqwest::blocking::Client::builder()
        .user_agent("Frost music player")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .build()?;
    let sums = http
        .get(format!("{RELEASES}/SHA2-256SUMS"))
        .send()?
        .error_for_status()?
        .text()?;
    let want = checksum_for(&sums, ASSET).ok_or_else(|| anyhow!("no checksum for {ASSET}"))?;
    let bytes = http
        .get(format!("{RELEASES}/{ASSET}"))
        .send()?
        .error_for_status()?
        .bytes()?;
    let got: String = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if got != want {
        return Err(anyhow!("the download failed its SHA-256 check"));
    }
    let bin = data_dir.join("bin");
    let tmp = bin.join("yt-dlp.new");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp)?;
    if cfg!(windows) {
        let zip = bin.join("yt-dlp_win.zip.part");
        std::fs::write(&zip, &bytes)?;
        // Windows 10 1803+ ships bsdtar, which reads zip; called by full path so PATH can't swap it
        let tar =
            PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
                .join("System32")
                .join("tar.exe");
        let ok = command(&tar)
            .arg("-xf")
            .arg(&zip)
            .arg("-C")
            .arg(&tmp)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        let _ = std::fs::remove_file(&zip);
        if !ok {
            return Err(anyhow!("couldn't unpack {ASSET}"));
        }
    } else {
        std::fs::write(tmp.join(exe_name()), &bytes)?;
        make_executable(&tmp.join(exe_name()));
    }
    if !runnable(&tmp.join(exe_name())) {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(anyhow!("the downloaded yt-dlp does not run"));
    }
    let dst = private_dir(data_dir);
    let _ = std::fs::remove_dir_all(&dst);
    std::fs::rename(&tmp, &dst)?;
    Ok(private_exe(data_dir))
}

#[derive(Default)]
struct Lane {
    queue: VecDeque<(String, bool)>,
    running: Vec<String>,
    workers: usize,
}

pub struct Resolver {
    bin: RwLock<Option<PathBuf>>,
    /// set while Frost downloads its yt-dlp; requests wait for it instead of failing
    provisioning: AtomicBool,
    problem: Mutex<Option<String>>,
    cache: Arc<Cache>,
    breakers: Arc<Breakers>,
    updating: AtomicBool,
    turns: Mutex<Vec<(String, Arc<Mutex<()>>)>>,
    lane: Mutex<Lane>,
    work: Condvar,
    landed: Condvar,
}

impl Resolver {
    pub fn new(bin: Option<PathBuf>, cache: Arc<Cache>, breakers: Arc<Breakers>) -> Self {
        Resolver {
            bin: RwLock::new(bin),
            provisioning: AtomicBool::new(false),
            problem: Mutex::new(None),
            cache,
            breakers,
            updating: AtomicBool::new(false),
            turns: Mutex::new(Vec::new()),
            lane: Mutex::new(Lane::default()),
            work: Condvar::new(),
            landed: Condvar::new(),
        }
    }

    fn lane(&self) -> std::sync::MutexGuard<'_, Lane> {
        match self.lane.lock() {
            Ok(l) => l,
            Err(p) => p.into_inner(),
        }
    }

    fn known(&self, vid: &str) -> Option<Stream> {
        self.cache
            .get(&format!("aud:{vid}"), URL_TTL)
            .and_then(|hit| serde_json::from_str::<Stream>(&hit).ok())
    }

    fn dead(&self, vid: &str) -> bool {
        self.cache.is_miss(&format!("aud:{vid}"), MISS_TTL)
    }

    fn bury(&self, vid: &str) {
        self.cache.put_miss(&format!("aud:{vid}"));
    }

    pub fn resolve_patiently(&self, vid: &str) -> Result<Stream> {
        if let Some(s) = self.known(vid) {
            return Ok(s);
        }
        {
            let mut l = self.lane();
            let started = Instant::now();
            while l.queue.iter().any(|(q, _)| q == vid) || l.running.iter().any(|r| r == vid) {
                let left = PATIENCE.saturating_sub(started.elapsed());
                if left.is_zero() {
                    break;
                }
                l = match self
                    .landed
                    .wait_timeout(l, left.min(Duration::from_millis(250)))
                {
                    Ok((g, _)) => g,
                    Err(p) => p.into_inner().0,
                };
            }
        }
        self.resolve(vid)
    }

    fn keep(&self, vid: &str, s: &Stream) {
        if let Ok(json) = serde_json::to_string(s) {
            self.cache.put(&format!("aud:{vid}"), &json);
        }
    }

    pub fn prefetch(self: &Arc<Self>, ids: &[String], urgent: bool) {
        if !self.available() {
            return;
        }
        let fresh: Vec<&String> = ids
            .iter()
            .filter(|v| valid_id(v) && !self.dead(v) && self.known(v).is_none())
            .collect();
        if fresh.is_empty() {
            return;
        }
        let mut l = self.lane();
        let order: Vec<&String> = if urgent {
            fresh.into_iter().rev().collect()
        } else {
            fresh
        };
        for v in order {
            if l.running.iter().any(|r| r == v) {
                continue;
            }
            l.queue.retain(|(q, _)| q != v);
            if urgent {
                l.queue.push_front((v.clone(), true));
            } else {
                l.queue.push_back((v.clone(), false));
            }
        }
        while l.queue.len() > BACKLOG {
            l.queue.pop_back();
        }
        while l.workers < POOL && l.workers < l.queue.len() {
            l.workers += 1;
            let me = self.clone();
            std::thread::spawn(move || me.worker());
        }
        drop(l);
        self.work.notify_all();
    }

    fn worker(&self) {
        loop {
            let batch = {
                let mut l = self.lane();
                let started = Instant::now();
                while l.queue.is_empty() {
                    let left = Duration::from_secs(30).saturating_sub(started.elapsed());
                    if left.is_zero() {
                        l.workers -= 1;
                        return;
                    }
                    l = match self.work.wait_timeout(l, left) {
                        Ok((g, _)) => g,
                        Err(p) => p.into_inner().0,
                    };
                }
                let Some((first, _)) = l.queue.pop_front() else {
                    continue;
                };
                l.running.push(first.clone());
                vec![first]
            };
            let todo: Vec<String> = batch
                .iter()
                .filter(|v| self.known(v).is_none())
                .cloned()
                .collect();
            if !todo.is_empty() && self.breakers.ready(BREAKER) {
                self.many(&todo);
            }
            let mut l = self.lane();
            l.running.retain(|r| !batch.contains(r));
            drop(l);
            self.landed.notify_all();
        }
    }

    fn many(&self, ids: &[String]) {
        let Ok(bin) = self.wait_bin() else { return };
        let mut c = command(&bin);
        c.args(EXTRACT)
            .args(["-O", ROW])
            .args(
                ids.iter()
                    .map(|v| format!("https://www.youtube.com/watch?v={v}")),
            )
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let started = Instant::now();
        let Ok(mut child) = c.spawn() else {
            self.breakers.failed(BREAKER);
            return;
        };
        let mut got = 0;
        let mut seen: Vec<String> = Vec::new();
        if let Some(out) = child.stdout.take() {
            for line in BufReader::new(out).lines().map_while(|l| l.ok()) {
                let Some((vid, s)) = parse_batch(&line) else {
                    continue;
                };
                if !ids.iter().any(|v| v == &vid) {
                    continue;
                }
                self.keep(&vid, &s);
                seen.push(vid.clone());
                got += 1;
                let mut l = self.lane();
                l.running.retain(|r| *r != vid);
                drop(l);
                self.landed.notify_all();
            }
        }
        let _ = child.wait();
        if got > 0 {
            for v in ids.iter().filter(|v| !seen.contains(v)) {
                self.bury(v);
            }
            self.breakers.succeeded(BREAKER);
        } else {
            self.breakers.failed(BREAKER);
        }
        crate::log::line(
            "pre",
            &format!(
                "{got}/{} ready in {:.1}s",
                ids.len(),
                started.elapsed().as_secs_f64()
            ),
        );
    }

    fn ride(&self, vid: &str) {
        let mut l = self.lane();
        l.queue.retain(|(q, _)| q != vid);
        let started = Instant::now();
        while l.running.iter().any(|r| r == vid) {
            let left = RIDE.saturating_sub(started.elapsed());
            if left.is_zero() {
                return;
            }
            l = match self
                .landed
                .wait_timeout(l, left.min(Duration::from_millis(250)))
            {
                Ok((g, _)) => g,
                Err(p) => p.into_inner().0,
            };
        }
    }

    fn turn(&self, vid: &str) -> Arc<Mutex<()>> {
        let mut turns = match self.turns.lock() {
            Ok(t) => t,
            Err(p) => p.into_inner(),
        };
        if let Some((_, m)) = turns.iter().find(|(k, _)| k == vid) {
            return m.clone();
        }
        if turns.len() >= 64 {
            turns.remove(0);
        }
        let m = Arc::new(Mutex::new(()));
        turns.push((vid.to_string(), m.clone()));
        m
    }

    pub fn available(&self) -> bool {
        ON_PHONE || self.current().is_some() || self.provisioning.load(Ordering::SeqCst)
    }

    fn current(&self) -> Option<PathBuf> {
        match self.bin.read() {
            Ok(b) => b.clone(),
            Err(p) => p.into_inner().clone(),
        }
    }

    /// `ready`, `provisioning` or `missing`, plus the last setup error for the UI.
    pub fn status(&self) -> (&'static str, Option<String>) {
        let problem = self.problem.lock().ok().and_then(|p| p.clone());
        if ON_PHONE && cfg!(feature = "native-youtube") {
            ("ready", None)
        } else if self.provisioning.load(Ordering::SeqCst) {
            ("provisioning", None)
        } else if self.current().is_some() {
            ("ready", None)
        } else {
            ("missing", problem)
        }
    }

    /// The executable, waiting (up to two minutes) while a first-run download is still going.
    fn wait_bin(&self) -> Result<PathBuf> {
        let until = Instant::now() + Duration::from_secs(120);
        loop {
            if let Some(b) = self.current() {
                return Ok(b);
            }
            if !self.provisioning.load(Ordering::SeqCst) || Instant::now() > until {
                let why = self.problem.lock().ok().and_then(|p| p.clone());
                return Err(anyhow!(
                    "{}",
                    why.unwrap_or_else(|| "the streaming engine (yt-dlp) is not set up".into())
                ));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    /// Fetches Frost's own yt-dlp in the background (first run, damaged copy, or the user's Repair).
    /// The old copy, if any, keeps working until the new one is verified and swapped in.
    pub fn provision(self: &Arc<Self>, data_dir: PathBuf) {
        if ON_PHONE {
            // test build 1 downloaded the Linux copy, which a phone can't run: drop it
            let _ = std::fs::remove_dir_all(private_dir(&data_dir));
            if !cfg!(feature = "native-youtube") {
                if let Ok(mut p) = self.problem.lock() {
                    *p = Some(PHONE_NO_ENGINE.into());
                }
            }
            return;
        }
        if self.provisioning.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(mut p) = self.problem.lock() {
            *p = None;
        }
        let me = self.clone();
        std::thread::spawn(move || {
            let t0 = Instant::now();
            let got = fetch_ytdlp(&data_dir).or_else(|e| {
                crate::log::line("ytdlp", &format!("first try failed: {e}; retrying"));
                fetch_ytdlp(&data_dir)
            });
            match got {
                Ok(exe) => {
                    if let Ok(mut b) = me.bin.write() {
                        *b = Some(exe.clone());
                    }
                    let _ = std::fs::remove_file(legacy_exe(&data_dir));
                    crate::log::line("ytdlp", &format!("ready {exe:?} in {:?}", t0.elapsed()));
                }
                Err(e) => {
                    crate::log::line("ytdlp", &format!("setup FAILED: {e}"));
                    if let Ok(mut p) = me.problem.lock() {
                        *p = Some(format!("Couldn't set up the streaming engine: {e}. Check the internet connection, then use Settings › Repair."));
                    }
                }
            }
            me.provisioning.store(false, Ordering::SeqCst);
        });
    }

    fn run<I, S>(&self, args: I) -> Result<String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let bin = self.wait_bin()?;
        // without this yt-dlp writes in the Windows code page and non-Latin titles lose their letters
        let out = command(&bin)
            .args(["--encoding", "utf-8"])
            .args(args)
            .output()?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let line = err
                .lines()
                .find(|l| l.contains("ERROR"))
                .unwrap_or_else(|| err.lines().last().unwrap_or("failed"));
            return Err(anyhow!("{}", line.trim()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// Runs yt-dlp with fixed arguments; the caller validates any URL it passes.
    pub fn ytdlp(&self, args: &[&str]) -> Result<String> {
        self.run(args)
    }

    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<crate::model::Track>> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(vec![]);
        }
        if !self.breakers.ready(SEARCH_BREAKER) {
            return Err(anyhow!("yt-dlp search is cooling down"));
        }
        let target = format!("ytsearch{}:{}", limit.clamp(1, 50), q);
        if ON_PHONE {
            let out = native::search(q, limit.clamp(1, 50));
            match &out {
                Ok(_) => self.breakers.succeeded(SEARCH_BREAKER),
                Err(_) => self.breakers.failed(SEARCH_BREAKER),
            }
            return out;
        }
        let out = self.run([
            "--flat-playlist",
            "--no-warnings",
            "--no-progress",
            "--no-playlist-reverse",
            "--socket-timeout",
            "10",
            "--retries",
            "1",
            "-O",
            "%(id)s\t%(duration)s\t%(channel,uploader|)s\t%(title)s",
            &target,
        ]);
        match out {
            Ok(text) => {
                self.breakers.succeeded(SEARCH_BREAKER);
                Ok(text.lines().filter_map(parse_row).collect())
            }
            Err(e) => {
                self.breakers.failed(SEARCH_BREAKER);
                Err(e)
            }
        }
    }

    pub fn resolve(&self, vid: &str) -> Result<Stream> {
        self.lookup(vid, false)
    }

    pub fn resolve_fresh(&self, vid: &str) -> Result<Stream> {
        self.lookup(vid, true)
    }

    fn lookup(&self, vid: &str, fresh: bool) -> Result<Stream> {
        if !valid_id(vid) {
            return Err(anyhow!("not a video id"));
        }
        if !fresh {
            if let Some(s) = self.known(vid) {
                return Ok(s);
            }
            if self.dead(vid) {
                // remembered for a few minutes so a dead upload fails fast; still reads as unavailable
                return Err(anyhow!(
                    "Video unavailable (this upload failed a moment ago)"
                ));
            }
            self.ride(vid);
            if let Some(s) = self.known(vid) {
                return Ok(s);
            }
        }
        let turn = self.turn(vid);
        let _held = match turn.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if !fresh {
            if let Some(s) = self.known(vid) {
                return Ok(s);
            }
        }
        if ON_PHONE {
            if !self.breakers.ready(BREAKER) {
                return Err(anyhow!("resolver is cooling down"));
            }
            let stream = native::stream(vid).inspect_err(|e| {
                if unplayable(&e.to_string()) {
                    self.bury(vid);
                } else {
                    self.breakers.failed(BREAKER);
                }
            })?;
            self.breakers.succeeded(BREAKER);
            self.keep(vid, &stream);
            return Ok(stream);
        }
        self.wait_bin()?;
        if !self.breakers.ready(BREAKER) {
            return Err(anyhow!("resolver is cooling down"));
        }
        let page = format!("https://www.youtube.com/watch?v={vid}");
        let mut args: Vec<&str> = EXTRACT.to_vec();
        args.retain(|a| *a != "--ignore-errors");
        args.extend(["-O", "%(url)s\t%(ext)s\t%(duration)s\t%(abr)s", &page]);
        let out = self.run(args);
        let text = match out {
            Ok(t) => {
                self.breakers.succeeded(BREAKER);
                t
            }
            Err(e) => {
                if unplayable(&e.to_string()) {
                    self.bury(vid);
                    self.breakers.succeeded(BREAKER);
                } else {
                    self.breakers.failed(BREAKER);
                }
                return Err(e);
            }
        };
        let stream = parse_stream(&text).ok_or_else(|| anyhow!("no audio stream"))?;
        self.keep(vid, &stream);
        Ok(stream)
    }

    pub fn maybe_update(self: &Arc<Self>) {
        let Some(bin) = self.current() else { return };
        if self.cache.get("ytdlp:checked", UPDATE_TTL).is_some() {
            return;
        }
        if self.updating.swap(true, Ordering::SeqCst) {
            return;
        }
        self.cache.put("ytdlp:checked", "1");
        let me = self.clone();
        std::thread::spawn(move || {
            let _ = command(&bin)
                .args(["-U", "--no-warnings"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            me.updating.store(false, Ordering::SeqCst);
        });
    }
}

fn parse_row(line: &str) -> Option<crate::model::Track> {
    let mut parts = line.splitn(4, '\t');
    let vid = parts.next()?.trim();
    let dur = parts.next()?.trim();
    // yt-dlp prints NA for a field it has no value for
    let channel = Some(parts.next()?.trim())
        .filter(|c| *c != "NA")
        .unwrap_or("");
    let title = parts.next()?.trim();
    if !valid_id(vid) || title.is_empty() {
        return None;
    }
    let secs: f64 = dur.parse().unwrap_or(0.0);
    Some(crate::model::Track {
        vid: vid.to_string(),
        title: title.to_string(),
        artist: channel.to_string(),
        dur: (secs.max(0.0) * 1000.0) as u64,
        thumb: format!("https://i.ytimg.com/vi/{vid}/mqdefault.jpg"),
    })
}

/// Why YouTube wouldn't give a stream, read from yt-dlp's error line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    Removed,
    Private,
    /// "Video unavailable": blocked in this country or withdrawn by the rights holder
    Blocked,
    AgeRestricted,
    MembersOnly,
    NotYetLive,
    /// YouTube wants a signed-in session or a bot check: affects every video, not this song
    SignIn,
    NoFormats,
    Network,
    Extraction,
    Busy,
    NoEngine,
}

impl Failure {
    /// This upload will keep failing: look for another upload of the song.
    pub fn permanent(self) -> bool {
        matches!(
            self,
            Failure::Removed
                | Failure::Private
                | Failure::Blocked
                | Failure::AgeRestricted
                | Failure::MembersOnly
                | Failure::NotYetLive
                | Failure::NoFormats
        )
    }
    /// Worth one more try in a moment.
    pub fn transient(self) -> bool {
        matches!(self, Failure::Network | Failure::Extraction)
    }
    pub fn label(self) -> &'static str {
        match self {
            Failure::Removed => "the upload was removed",
            Failure::Private => "the upload is private",
            Failure::Blocked => "the upload isn't available in your country or was withdrawn",
            Failure::AgeRestricted => "the upload is age-restricted (needs a signed-in account)",
            Failure::MembersOnly => "the upload is for channel members only",
            Failure::NotYetLive => "the upload is a live stream or premiere that hasn't started",
            Failure::SignIn => "YouTube is asking for a sign-in or bot check right now",
            Failure::NoFormats => "the upload has no playable audio",
            Failure::Network => "the network didn't answer",
            Failure::Extraction => {
                "the streaming engine couldn't read the page (it may need an update)"
            }
            Failure::Busy => "the streaming engine is pausing after repeated errors",
            Failure::NoEngine if ON_PHONE => PHONE_NO_ENGINE,
            Failure::NoEngine => "the streaming engine isn't set up",
        }
    }
}

pub fn classify(err: &str) -> Failure {
    let e = err.to_ascii_lowercase();
    let has = |ks: &[&str]| ks.iter().any(|k| e.contains(k));
    if has(&["cooling down"]) {
        Failure::Busy
    } else if e.contains("on phones")
        || (has(&["yt-dlp", "engine"]) && has(&["not found", "missing", "isn't set up"]))
    {
        Failure::NoEngine
    } else if has(&["private video", "video is private"]) {
        Failure::Private
    } else if has(&["members-only", "members only", "join this channel"]) {
        Failure::MembersOnly
    } else if has(&[
        "confirm your age",
        "age-restricted",
        "age restricted",
        "inappropriate for some users",
    ]) {
        Failure::AgeRestricted
    } else if has(&[
        "not a bot",
        "sign in to confirm",
        "login required",
        "use --cookies",
    ]) {
        Failure::SignIn
    } else if has(&[
        "live event",
        "is live",
        "premieres in",
        "premiere will begin",
    ]) {
        Failure::NotYetLive
    } else if has(&[
        "removed",
        "terminated",
        "no longer available",
        "account associated",
    ]) {
        Failure::Removed
    } else if has(&[
        "video unavailable",
        "video is unavailable",
        "not available in your country",
        "blocked it in your country",
        "this video is not available",
    ]) {
        Failure::Blocked
    } else if has(&[
        "no video formats",
        "requested format is not available",
        "no audio stream",
    ]) {
        Failure::NoFormats
    } else if has(&[
        "timed out",
        "timeout",
        "connection",
        "network",
        "unable to download webpage",
        "http error 5",
        "temporary failure",
        "getaddrinfo",
        "reset by peer",
        "eof occurred",
    ]) {
        Failure::Network
    } else {
        Failure::Extraction
    }
}

pub fn unplayable(err: &str) -> bool {
    classify(err).permanent()
}

fn parse_batch(line: &str) -> Option<(String, Stream)> {
    let (vid, rest) = line.trim().split_once('\t')?;
    valid_id(vid).then_some(())?;
    Some((vid.to_string(), parse_stream(rest)?))
}

fn parse_stream(text: &str) -> Option<Stream> {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("http"))?;
    let mut parts = line.split('\t');
    let url = parts.next()?.trim().to_string();
    let ext = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let dur = parts
        .next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .unwrap_or(0.0);
    let abr = parts
        .next()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .unwrap_or(0.0);
    if url.is_empty() {
        return None;
    }
    Some(Stream {
        url,
        mime: mime_for(&ext).to_string(),
        dur: dur.max(0.0),
        abr: abr.max(0.0),
    })
}

pub fn default_breakers() -> Arc<Breakers> {
    Arc::new(Breakers::new(3, Duration::from_secs(45)))
}

#[cfg(test)]
mod tests {
    #[test]
    fn failed_searches_never_cool_down_song_resolving() {
        let b = super::default_breakers();
        for _ in 0..10 {
            b.failed(super::SEARCH_BREAKER);
        }
        assert!(!b.ready(super::SEARCH_BREAKER));
        assert!(b.ready(super::BREAKER));
    }

    #[test]
    fn checksum_is_read_for_the_exact_asset_only() {
        let sums = "aaaa  yt-dlp\n\
                    f5b1b60670e58b85079603c2c86e4a55ca71f50247061322ed7eec193dd65ea5  yt-dlp_win.zip\n\
                    0000000000000000000000000000000000000000000000000000000000000000 *yt-dlp_win.zip.sig\n";
        assert_eq!(
            checksum_for(sums, "yt-dlp_win.zip").as_deref(),
            Some("f5b1b60670e58b85079603c2c86e4a55ca71f50247061322ed7eec193dd65ea5")
        );
        assert_eq!(
            checksum_for(sums, "yt-dlp"),
            None,
            "a short hash is rejected"
        );
        assert_eq!(checksum_for(sums, "yt-dlp.exe"), None);
    }

    use super::*;

    #[test]
    fn only_real_video_ids_pass() {
        assert!(valid_id("dQw4w9WgXcQ"));
        assert!(valid_id("_-aA09Zz123"));
        assert!(!valid_id("dQw4w9WgXc"));
        assert!(!valid_id("dQw4w9WgXcQQ"));
        assert!(!valid_id(""));
        assert!(!valid_id("../../etc/pa"));
        assert!(!valid_id("a b c d e f g"));
        assert!(!valid_id("dQw4w9WgXc;"));
        assert!(!valid_id("dQw4w9WgX\nQ"));
    }

    #[test]
    fn a_bad_id_never_reaches_the_binary() {
        let r = Resolver::new(
            Some(PathBuf::from("/nonexistent/yt-dlp")),
            Arc::new(Cache::memory().unwrap()),
            default_breakers(),
        );
        let err = r.resolve("not an id").unwrap_err().to_string();
        assert_eq!(err, "not a video id");
    }

    #[test]
    fn stream_line_parses_and_maps_mime() {
        let s = parse_stream("https://x/y?a=1\tm4a\t213.089\t129.5\n").unwrap();
        assert_eq!(s.url, "https://x/y?a=1");
        assert_eq!(s.mime, "audio/mp4");
        assert_eq!(s.dur, 213.089);
        assert_eq!(s.abr, 129.5);
        assert_eq!(parse_stream("webm\t\t\t").map(|s| s.mime), None);
        assert_eq!(
            parse_stream("https://x\twebm\tNA\tNA").unwrap(),
            Stream {
                url: "https://x".into(),
                mime: "audio/webm".into(),
                dur: 0.0,
                abr: 0.0
            }
        );
    }

    #[test]
    fn content_errors_are_told_apart_from_network_errors() {
        assert!(unplayable("ERROR: [youtube] x: No video formats found!"));
        assert!(unplayable("ERROR: [youtube] x: Private video. Sign in"));
        assert!(unplayable(
            "ERROR: [youtube] x: This live event will begin in 3 hours"
        ));
        assert!(!unplayable("ERROR: Unable to download webpage: timed out"));
        assert!(!unplayable("resolver is cooling down"));
        let c = |e: &str| classify(e);
        assert_eq!(c(PHONE_NO_ENGINE), Failure::NoEngine);
        assert_eq!(
            c("ERROR: [youtube] 5qZQEq_C3vc: Video unavailable. This video is not available"),
            Failure::Blocked
        );
        assert_eq!(c("ERROR: [youtube] x: Video unavailable. This video has been removed by the uploader"), Failure::Removed);
        assert_eq!(
            c("ERROR: [youtube] x: Sign in to confirm you’re not a bot"),
            Failure::SignIn
        );
        assert_eq!(c("ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate for some users."), Failure::AgeRestricted);
        assert_eq!(
            c("ERROR: [youtube] x: Join this channel to get access to members-only content"),
            Failure::MembersOnly
        );
        assert_eq!(
            c("ERROR: [youtube] x: Unable to extract nsig function"),
            Failure::Extraction
        );
        assert_eq!(
            c("Video unavailable (this upload failed a moment ago)"),
            Failure::Blocked
        );
        assert_eq!(
            c("ERROR: [youtube] AAAAAAAAAAA: This video is unavailable"),
            Failure::Blocked
        );
        assert!(!Failure::SignIn.permanent() && !Failure::Network.permanent());
    }

    #[test]
    fn a_dead_id_fails_fast_without_the_binary() {
        let cache = Arc::new(Cache::memory().unwrap());
        cache.put_miss("aud:dQw4w9WgXcQ");
        let r = Resolver::new(
            Some(PathBuf::from("/nonexistent/yt-dlp")),
            cache,
            default_breakers(),
        );
        let t = Instant::now();
        assert_eq!(
            r.resolve("dQw4w9WgXcQ").unwrap_err().to_string(),
            "Video unavailable (this upload failed a moment ago)"
        );
        assert!(t.elapsed() < Duration::from_millis(200));
        assert!(r.resolve_fresh("dQw4w9WgXcQ").is_err());
    }

    #[test]
    fn batch_rows_carry_their_own_id() {
        let (v, s) = parse_batch("dQw4w9WgXcQ\thttps://x/y\tm4a\t213\t128\n").unwrap();
        assert_eq!(v, "dQw4w9WgXcQ");
        assert_eq!(s.url, "https://x/y");
        assert_eq!(s.dur, 213.0);
        assert!(parse_batch("bad\thttps://x\tm4a\t1\t1").is_none());
        assert!(parse_batch("dQw4w9WgXcQ\tERROR: nope").is_none());
        assert!(parse_batch("no tabs here").is_none());
    }

    #[test]
    fn a_cached_id_is_never_prefetched_again() {
        let cache = Arc::new(Cache::memory().unwrap());
        let s = Stream {
            url: "https://cached".into(),
            mime: "audio/mp4".into(),
            dur: 1.0,
            abr: 1.0,
        };
        cache.put("aud:dQw4w9WgXcQ", &serde_json::to_string(&s).unwrap());
        let r = Arc::new(Resolver::new(
            Some(PathBuf::from("/nonexistent/yt-dlp")),
            cache,
            default_breakers(),
        ));
        r.prefetch(&["dQw4w9WgXcQ".into(), "not-an-id".into()], true);
        assert!(r.lane().queue.is_empty());
        assert_eq!(r.lane().workers, 0);
    }

    #[test]
    fn a_click_takes_its_id_out_of_the_backlog() {
        let r = Arc::new(Resolver::new(
            None,
            Arc::new(Cache::memory().unwrap()),
            default_breakers(),
        ));
        let mut l = r.lane();
        l.queue.push_back(("aaaaaaaaaaa".into(), false));
        drop(l);
        r.ride("aaaaaaaaaaa");
        assert!(r.lane().queue.is_empty());
    }

    #[test]
    fn warning_lines_before_the_url_are_ignored() {
        let text = "WARNING: something\nhttps://good/url\tm4a\t10\t128\n";
        assert_eq!(parse_stream(text).unwrap().url, "https://good/url");
    }

    #[test]
    fn search_rows_keep_titles_that_contain_separators() {
        let t =
            parse_row("22-gbE-tjr0\t319\tEl Estepario\tBLINDING LIGHTS | DRUM\tCOVER.").unwrap();
        assert_eq!(t.vid, "22-gbE-tjr0");
        assert_eq!(t.artist, "El Estepario");
        assert_eq!(t.title, "BLINDING LIGHTS | DRUM\tCOVER.");
        assert_eq!(t.dur, 319_000);
        assert_eq!(t.thumb, "https://i.ytimg.com/vi/22-gbE-tjr0/mqdefault.jpg");
    }

    #[test]
    fn search_rows_with_a_junk_id_are_dropped() {
        assert!(parse_row("short\t10\tch\ttitle").is_none());
        assert!(parse_row("dQw4w9WgXcQ\t10\tch\t").is_none());
        assert!(parse_row("dQw4w9WgXcQ\tNA\tch\tLive now").unwrap().dur == 0);
    }

    #[test]
    fn a_resolved_url_is_served_from_cache_without_the_binary() {
        let cache = Arc::new(Cache::memory().unwrap());
        let stream = Stream {
            url: "https://cached/url".into(),
            mime: "audio/mp4".into(),
            dur: 1.0,
            abr: 128.0,
        };
        cache.put("aud:dQw4w9WgXcQ", &serde_json::to_string(&stream).unwrap());
        let r = Resolver::new(None, cache, default_breakers());
        assert!(!r.available());
        assert_eq!(r.resolve("dQw4w9WgXcQ").unwrap(), stream);
        assert!(r.resolve_fresh("dQw4w9WgXcQ").is_err());
    }

    #[test]
    fn the_breaker_opens_after_repeated_binary_failures() {
        let r = Resolver::new(
            Some(PathBuf::from("/nonexistent/yt-dlp")),
            Arc::new(Cache::memory().unwrap()),
            default_breakers(),
        );
        for _ in 0..3 {
            assert!(r.resolve("dQw4w9WgXcQ").is_err());
        }
        assert_eq!(
            r.resolve("dQw4w9WgXcQ").unwrap_err().to_string(),
            "resolver is cooling down"
        );
    }
}
