use crate::audio::Resolver;
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

const CAP: u64 = 600 * 1024 * 1024;
const CHUNK: usize = 64 * 1024;
const STALL: u32 = 45;
const FIRST: u64 = 64 * 1024;
const PIECE: u64 = 1024 * 1024;
const RETRIES: u32 = 4;
const STAMP: &str = "2";
const PRIME: u64 = 256 * 1024;
const LANES: usize = 6;
const KEEP: usize = 256;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode {
    Play,
    Warm,
    Prime,
}

fn boxes(b: &[u8], from: usize, to: usize) -> Vec<(usize, usize, [u8; 4])> {
    let mut out = Vec::new();
    let mut o = from;
    while o + 8 <= to {
        let mut sz = u32::from_be_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]) as usize;
        let kind = [b[o + 4], b[o + 5], b[o + 6], b[o + 7]];
        if sz == 1 && o + 16 <= to {
            let mut w = [0u8; 8];
            w.copy_from_slice(&b[o + 8..o + 16]);
            sz = u64::from_be_bytes(w) as usize;
        } else if sz == 0 {
            sz = to - o;
        }
        if sz < 8 || o + sz > to {
            break;
        }
        out.push((o, sz, kind));
        o += sz;
    }
    out
}

pub fn fix_head(b: &mut [u8]) -> bool {
    let top = boxes(b, 0, b.len());
    let Some(&(m, msz, _)) = top.iter().find(|x| &x.2 == b"moov") else {
        return false;
    };
    let kids = boxes(b, m + 8, m + msz);
    if !kids.iter().any(|x| &x.2 == b"mvex") {
        return false;
    }
    let mut hit = Vec::new();
    for &(o, s, k) in &kids {
        if &k == b"mvhd" {
            hit.push((o, k));
        }
        if &k != b"trak" {
            continue;
        }
        for &(o2, s2, k2) in &boxes(b, o + 8, o + s) {
            if &k2 == b"tkhd" {
                hit.push((o2, k2));
            }
            if &k2 == b"mdia" {
                for &(o3, _, k3) in &boxes(b, o2 + 8, o2 + s2) {
                    if &k3 == b"mdhd" {
                        hit.push((o3, k3));
                    }
                }
            }
        }
    }
    for (o, k) in hit {
        let extra = if &k == b"tkhd" { 4 } else { 0 };
        let (p, w) = if b[o + 8] == 0 {
            (o + 24 + extra, 4)
        } else {
            (o + 32 + extra, 8)
        };
        if p + w <= b.len() {
            b[p..p + w].fill(0);
        }
    }
    true
}

fn whole(up: &reqwest::blocking::Response) -> Option<u64> {
    total_of(
        up.headers()
            .get(reqwest::header::CONTENT_RANGE)?
            .to_str()
            .ok()?,
    )
}

fn total_of(range: &str) -> Option<u64> {
    range.rsplit('/').next()?.trim().parse().ok()
}

#[derive(Default)]
struct State {
    have: u64,
    total: u64,
    done: bool,
    err: Option<String>,
    mime: String,
    running: bool,
    full: bool,
    play: bool,
    gen: usize,
}

pub struct Blob {
    path: PathBuf,
    st: Mutex<State>,
    cv: Condvar,
}

impl Blob {
    fn settle(&self, err: Option<String>) {
        if let Ok(mut s) = self.st.lock() {
            s.done = true;
            if s.err.is_none() {
                s.err = err;
            }
        }
        self.cv.notify_all();
    }

    fn head(&self, total: u64, mime: &str) {
        if let Ok(mut s) = self.st.lock() {
            s.total = total;
            s.mime = mime.to_string();
        }
        self.cv.notify_all();
    }

    pub fn mime(&self) -> String {
        self.st
            .lock()
            .map(|s| s.mime.clone())
            .ok()
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| "audio/mp4".into())
    }

    fn wants(&self) -> (bool, bool) {
        self.st
            .lock()
            .map(|s| (s.full, s.play))
            .unwrap_or((true, true))
    }

    fn yield_to(&self, latest: usize) -> bool {
        let Ok(mut s) = self.st.lock() else {
            return false;
        };
        if !s.play || s.gen == latest {
            return false;
        }
        s.running = false;
        s.play = false;
        true
    }

    fn starving(&self) -> bool {
        self.st
            .lock()
            .map(|s| !s.done && s.err.is_none() && s.have < PRIME)
            .unwrap_or(false)
    }

    fn pause_at_head(&self) -> bool {
        let Ok(mut s) = self.st.lock() else {
            return false;
        };
        if s.full {
            return false;
        }
        s.running = false;
        true
    }

    fn grew(&self, have: u64) {
        if let Ok(mut s) = self.st.lock() {
            s.have = have;
        }
        self.cv.notify_all();
    }

    fn park<F>(&self, ready: F) -> Result<(u64, u64), String>
    where
        F: Fn(&State) -> bool,
    {
        let mut s = self.st.lock().map_err(|_| "blob lock".to_string())?;
        let mut idle = 0;
        loop {
            if let Some(e) = &s.err {
                return Err(e.clone());
            }
            if ready(&s) || s.done {
                return Ok((s.have, s.total));
            }
            let was = s.have;
            let (next, out) = self
                .cv
                .wait_timeout(s, Duration::from_secs(1))
                .map_err(|_| "blob lock".to_string())?;
            s = next;
            if out.timed_out() && s.have == was {
                idle += 1;
                if idle >= STALL {
                    return Err("upstream stalled".into());
                }
            } else {
                idle = 0;
            }
        }
    }

    pub fn total(&self) -> Result<u64, String> {
        let (_, total) = self.park(|s| s.total > 0)?;
        if total == 0 {
            return Err("no content length".into());
        }
        Ok(total)
    }

    fn past(&self, pos: u64) -> Result<u64, String> {
        let (have, _) = self.park(|s| s.have > pos)?;
        Ok(have)
    }

    pub fn reader(self: &Arc<Self>, start: u64, end: u64) -> io::Result<BlobReader> {
        Ok(BlobReader {
            f: fs::File::open(&self.path)?,
            pos: start,
            end,
            blob: self.clone(),
        })
    }
}

pub struct BlobReader {
    f: fs::File,
    pos: u64,
    end: u64,
    blob: Arc<Blob>,
}

impl Read for BlobReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.end || buf.is_empty() {
            return Ok(0);
        }
        let have = self.blob.past(self.pos).map_err(io::Error::other)?;
        if have <= self.pos {
            return Ok(0);
        }
        let stop = self.end.min(have);
        let want = ((stop - self.pos) as usize).min(buf.len());
        self.f.seek(SeekFrom::Start(self.pos))?;
        let got = self.f.read(&mut buf[..want])?;
        self.pos += got as u64;
        Ok(got)
    }
}

pub struct Blobs {
    dir: PathBuf,
    live: Mutex<Vec<(String, Arc<Blob>)>>,
    resolver: Arc<Resolver>,
    http: reqwest::blocking::Client,
    lanes: Mutex<usize>,
    lane_cv: Condvar,
    playing: AtomicUsize,
    latest: AtomicUsize,
    newest: Mutex<Option<Arc<Blob>>>,
}

fn body(dir: &Path, vid: &str) -> PathBuf {
    dir.join(format!("{vid}.m4a"))
}

fn stamp(dir: &Path, vid: &str) -> PathBuf {
    dir.join(format!("{vid}.ok"))
}

pub struct Facts {
    pub len: u64,
    pub mime: String,
    pub dur: f64,
}

fn finished(dir: &Path, vid: &str) -> Option<Facts> {
    let raw = fs::read_to_string(stamp(dir, vid)).ok()?;
    let mut p = raw.trim().split('\t');
    (p.next()? == STAMP).then_some(())?;
    let len: u64 = p.next()?.parse().ok()?;
    let mime = p.next()?.to_string();
    let dur: f64 = p.next()?.parse().ok()?;
    let got = fs::metadata(body(dir, vid)).ok()?.len();
    (len > 0 && len == got && !mime.is_empty()).then_some(Facts { len, mime, dur })
}

/// Whether a finished copy of `vid` is in the streamed-audio cache at `dir` (plays with no network).
pub fn cached(dir: &Path, vid: &str) -> bool {
    valid_vid(vid) && finished(dir, vid).is_some()
}

/// Removes `vid` from the cache at `dir`; returns the bytes freed. Only `<vid>.m4a` and its stamp are
/// touched, so nothing outside the cache can be reached through a crafted id.
pub fn forget(dir: &Path, vid: &str) -> u64 {
    if !valid_vid(vid) {
        return 0;
    }
    let len = fs::metadata(body(dir, vid)).map(|m| m.len()).unwrap_or(0);
    let gone = fs::remove_file(body(dir, vid)).is_ok();
    fs::remove_file(stamp(dir, vid)).ok();
    if gone {
        len
    } else {
        0
    }
}

/// Video ids in the cache folder (finished or partial).
pub fn ids(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let p = e.path();
                    (p.extension()? == "m4a").then(|| p.file_stem()?.to_str().map(String::from))?
                })
                .filter(|v| valid_vid(v))
                .collect()
        })
        .unwrap_or_default()
}

fn valid_vid(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 64
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl Blobs {
    pub fn new(
        dir: PathBuf,
        resolver: Arc<Resolver>,
        http: reqwest::blocking::Client,
    ) -> Arc<Self> {
        fs::create_dir_all(&dir).ok();
        Arc::new(Blobs {
            dir,
            live: Mutex::new(Vec::new()),
            resolver,
            http,
            lanes: Mutex::new(0),
            lane_cv: Condvar::new(),
            playing: AtomicUsize::new(0),
            latest: AtomicUsize::new(0),
            newest: Mutex::new(None),
        })
    }

    pub fn facts(&self, vid: &str) -> Option<Facts> {
        finished(&self.dir, vid)
    }

    pub fn open(self: &Arc<Self>, vid: &str) -> Arc<Blob> {
        self.get(vid, Mode::Play)
    }

    pub fn warm(self: &Arc<Self>, vid: &str) {
        self.get(vid, Mode::Warm);
    }

    pub fn prime(self: &Arc<Self>, vid: &str) {
        self.get(vid, Mode::Prime);
    }

    fn get(self: &Arc<Self>, vid: &str, mode: Mode) -> Arc<Blob> {
        let mut live = match self.live.lock() {
            Ok(l) => l,
            Err(p) => p.into_inner(),
        };
        let found = live
            .iter()
            .find(|(k, b)| k == vid && b.st.lock().map(|s| s.err.is_none()).unwrap_or(false))
            .map(|(_, b)| b.clone());
        let blob = match found {
            Some(b) => b,
            None => {
                live.retain(|(k, _)| k != vid);
                let ready = finished(&self.dir, vid);
                let size = ready.as_ref().map(|f| f.len).unwrap_or(0);
                let b = Arc::new(Blob {
                    path: body(&self.dir, vid),
                    st: Mutex::new(State {
                        have: size,
                        total: size,
                        done: ready.is_some(),
                        mime: ready.as_ref().map(|f| f.mime.clone()).unwrap_or_default(),
                        ..State::default()
                    }),
                    cv: Condvar::new(),
                });
                if live.len() >= KEEP {
                    if let Some(i) = live.iter().position(|(_, x)| {
                        x.st.lock().map(|s| s.done || !s.running).unwrap_or(true)
                    }) {
                        live.remove(i);
                    }
                }
                live.push((vid.to_string(), b.clone()));
                b
            }
        };
        drop(live);
        let spawn = match blob.st.lock() {
            Ok(mut s) if !s.done => {
                if mode != Mode::Prime {
                    s.full = true;
                }
                if mode == Mode::Play {
                    s.play = true;
                    s.gen = self.latest.fetch_add(1, Ordering::SeqCst) + 1;
                }
                let go = !s.running;
                s.running = true;
                go
            }
            _ => false,
        };
        if mode == Mode::Play {
            if let Ok(mut n) = self.newest.lock() {
                *n = Some(blob.clone());
            }
        }
        blob.cv.notify_all();
        self.lane_cv.notify_all();
        if spawn {
            let me = self.clone();
            let out = blob.clone();
            let want = vid.to_string();
            std::thread::spawn(move || me.run(&want, &out, mode));
        }
        blob
    }

    fn run(&self, vid: &str, blob: &Blob, mode: Mode) {
        if mode == Mode::Play {
            self.playing.fetch_add(1, Ordering::SeqCst);
        }
        if mode == Mode::Warm {
            let started = std::time::Instant::now();
            while self.playing.load(Ordering::SeqCst) > 0
                && !blob.wants().1
                && started.elapsed() < Duration::from_secs(90)
            {
                std::thread::sleep(Duration::from_millis(250));
            }
        }
        let lane = mode != Mode::Play && self.enter(blob);
        let got = self.pull(vid, blob, mode);
        if lane {
            self.leave();
        }
        if mode == Mode::Play {
            self.playing.fetch_sub(1, Ordering::SeqCst);
        }
        match got {
            Ok(true) => blob.settle(None),
            Ok(false) => blob.cv.notify_all(),
            Err(e) => {
                crate::log::line("blob", &format!("{vid} FAILED: {e}"));
                blob.settle(Some(e));
            }
        }
    }

    fn hungry(&self) -> bool {
        self.newest
            .lock()
            .ok()
            .and_then(|n| n.as_ref().map(|b| b.starving()))
            .unwrap_or(false)
    }

    fn enter(&self, blob: &Blob) -> bool {
        let started = std::time::Instant::now();
        while self.hungry() && !blob.wants().1 && started.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(100));
        }
        let mut n = match self.lanes.lock() {
            Ok(n) => n,
            Err(p) => p.into_inner(),
        };
        while *n >= LANES {
            if blob.wants().1 {
                return false;
            }
            n = match self.lane_cv.wait_timeout(n, Duration::from_millis(200)) {
                Ok((g, _)) => g,
                Err(p) => p.into_inner().0,
            };
        }
        *n += 1;
        true
    }

    fn leave(&self) {
        if let Ok(mut n) = self.lanes.lock() {
            *n = n.saturating_sub(1);
        }
        self.lane_cv.notify_all();
    }

    fn pull(&self, vid: &str, blob: &Blob, mode: Mode) -> Result<bool, String> {
        let first = if mode == Mode::Prime {
            self.resolver.resolve_patiently(vid)
        } else {
            self.resolver.resolve(vid)
        }
        .map_err(|e| e.to_string())?;
        let (had, known) = blob.st.lock().map(|s| (s.have, s.total)).unwrap_or((0, 0));
        let resume = had > 0 && known > 0;
        let mut f = if resume {
            let mut f = fs::OpenOptions::new()
                .write(true)
                .open(&blob.path)
                .map_err(|e| e.to_string())?;
            f.seek(SeekFrom::Start(had)).map_err(|e| e.to_string())?;
            f
        } else {
            fs::File::create(&blob.path).map_err(|e| e.to_string())?
        };
        let mut url = first.url.clone();
        let started = std::time::Instant::now();
        let mut buf = vec![0u8; CHUNK];
        let (mut done, mut total, mut fresh, mut miss) = if resume {
            (had, known, false, 0u32)
        } else {
            (0u64, 0u64, false, 0u32)
        };
        while total == 0 || done < total {
            if done > 0 && blob.yield_to(self.latest.load(Ordering::SeqCst)) {
                f.flush().map_err(|e| e.to_string())?;
                crate::log::line("blob", &format!("{vid} paused at {done} for a newer song"));
                return Ok(false);
            }
            if done >= PRIME && blob.pause_at_head() {
                f.flush().map_err(|e| e.to_string())?;
                crate::log::line(
                    "blob",
                    &format!(
                        "{vid} primed {done} bytes in {:.1}s",
                        started.elapsed().as_secs_f64()
                    ),
                );
                return Ok(false);
            }
            let full = blob.wants().0;
            let size = if full {
                PIECE
            } else {
                PRIME.saturating_sub(done).max(FIRST)
            };
            let last = if total > 0 {
                (done + size - 1).min(total - 1)
            } else if full {
                done + FIRST - 1
            } else {
                done + PRIME - 1
            };
            let mut up = match self.grab(&url, done, last) {
                Ok(r) => r,
                Err(e) => {
                    miss += 1;
                    if miss > RETRIES {
                        return Err(e);
                    }
                    continue;
                }
            };
            let code = up.status().as_u16();
            if matches!(code, 403 | 410) && !fresh {
                fresh = true;
                url = self
                    .resolver
                    .resolve_fresh(vid)
                    .map_err(|e| e.to_string())?
                    .url;
                continue;
            }
            if code != 206 && code != 200 {
                return Err(format!("upstream {code}"));
            }
            if total == 0 {
                total = if code == 206 {
                    whole(&up).unwrap_or(0)
                } else {
                    up.content_length().unwrap_or(0)
                };
                if total == 0 {
                    return Err("upstream sent no length".into());
                }
                blob.head(total, &first.mime);
            }
            if code == 200 && done > 0 {
                return Err("upstream ignored the range".into());
            }
            let before = done;
            if done == 0 {
                let mut lead = Vec::new();
                if up.read_to_end(&mut lead).is_err() || lead.is_empty() {
                    miss += 1;
                    if miss > RETRIES {
                        return Err("first piece failed".into());
                    }
                    continue;
                }
                lead.truncate(total as usize);
                fix_head(&mut lead);
                f.write_all(&lead).map_err(|e| e.to_string())?;
                done = lead.len() as u64;
                blob.grew(done);
                miss = 0;
                continue;
            }
            loop {
                match up.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let n = (n as u64).min(total - done) as usize;
                        f.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                        done += n as u64;
                        blob.grew(done);
                        if done >= total {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            if done == before {
                miss += 1;
                if miss > RETRIES {
                    return Err(format!("stalled at {done}/{total}"));
                }
            } else {
                miss = 0;
            }
        }
        f.flush().map_err(|e| e.to_string())?;
        drop(f);
        fs::write(
            stamp(&self.dir, vid),
            format!("{STAMP}\t{done}\t{}\t{}", first.mime, first.dur),
        )
        .map_err(|e| e.to_string())?;
        crate::log::line(
            "blob",
            &format!(
                "{vid} cached {done} bytes in {:.1}s",
                started.elapsed().as_secs_f64()
            ),
        );
        self.prune();
        Ok(true)
    }

    fn grab(&self, url: &str, from: u64, to: u64) -> Result<reqwest::blocking::Response, String> {
        if !crate::stream::is_media_host(url) {
            return Err("not a YouTube media host".into());
        }
        self.http
            .get(url)
            .header(reqwest::header::RANGE, format!("bytes={from}-{to}"))
            .timeout(Duration::from_secs(20))
            .send()
            .map_err(|e| e.to_string())
    }

    fn prune(&self) {
        let Ok(rd) = fs::read_dir(&self.dir) else {
            return;
        };
        let mut rows: Vec<(std::time::SystemTime, u64, PathBuf)> = rd
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().is_some_and(|x| x == "m4a"))
            .filter_map(|e| {
                let md = e.metadata().ok()?;
                Some((md.modified().ok()?, md.len(), e.path()))
            })
            .collect();
        let mut sum: u64 = rows.iter().map(|r| r.1).sum();
        if sum <= CAP {
            return;
        }
        rows.sort_by_key(|r| r.0);
        let keep: Vec<String> = match self.live.lock() {
            Ok(l) => l.iter().map(|(k, _)| k.clone()).collect(),
            Err(p) => p.into_inner().iter().map(|(k, _)| k.clone()).collect(),
        };
        for (_, len, path) in rows {
            if sum <= CAP {
                break;
            }
            let Some(vid) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if keep.iter().any(|k| k == vid) {
                continue;
            }
            let mark = stamp(&self.dir, vid);
            if fs::remove_file(&path).is_ok() {
                fs::remove_file(mark).ok();
                sum = sum.saturating_sub(len);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blob(have: u64, total: u64, done: bool) -> Arc<Blob> {
        Arc::new(Blob {
            path: PathBuf::from("/nonexistent"),
            st: Mutex::new(State {
                have,
                total,
                done,
                err: None,
                mime: String::new(),
                ..State::default()
            }),
            cv: Condvar::new(),
        })
    }

    fn bx(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut v = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        v.extend_from_slice(kind);
        v.extend_from_slice(body);
        v
    }

    fn movie(fragmented: bool) -> Vec<u8> {
        let mut mvhd = vec![0u8; 100];
        mvhd[12..16].copy_from_slice(&44100u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&10_349_004u32.to_be_bytes());
        let mut tkhd = vec![0u8; 84];
        tkhd[20..24].copy_from_slice(&10_349_004u32.to_be_bytes());
        let mut mdhd = vec![0u8; 24];
        mdhd[12..16].copy_from_slice(&44100u32.to_be_bytes());
        mdhd[16..20].copy_from_slice(&10_349_004u32.to_be_bytes());
        let mdia = bx(b"mdia", &bx(b"mdhd", &mdhd));
        let mut trak = bx(b"tkhd", &tkhd);
        trak.extend(mdia);
        let mut moov = bx(b"mvhd", &mvhd);
        moov.extend(bx(b"trak", &trak));
        if fragmented {
            moov.extend(bx(b"mvex", &bx(b"trex", &[0u8; 24])));
        }
        let mut out = bx(b"ftyp", b"dash\0\0\0\0iso6mp41");
        out.extend(bx(b"moov", &moov));
        out.extend(bx(b"sidx", &[0u8; 24]));
        out
    }

    fn read_u32(b: &[u8], at: usize) -> u32 {
        u32::from_be_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
    }

    #[test]
    fn a_fragmented_movie_loses_its_double_counted_duration() {
        let mut m = movie(true);
        assert!(fix_head(&mut m));
        let top = boxes(&m, 0, m.len());
        let (mo, ms, _) = top.into_iter().find(|x| &x.2 == b"moov").unwrap();
        for (o, s, k) in boxes(&m, mo + 8, mo + ms) {
            if &k == b"mvhd" {
                assert_eq!(read_u32(&m, o + 20), 44100);
                assert_eq!(read_u32(&m, o + 24), 0);
            }
            if &k == b"trak" {
                for (o2, s2, k2) in boxes(&m, o + 8, o + s) {
                    if &k2 == b"tkhd" {
                        assert_eq!(read_u32(&m, o2 + 28), 0);
                    }
                    if &k2 == b"mdia" {
                        let (o3, _, _) = boxes(&m, o2 + 8, o2 + s2)[0];
                        assert_eq!(read_u32(&m, o3 + 20), 44100);
                        assert_eq!(read_u32(&m, o3 + 24), 0);
                    }
                }
            }
        }
    }

    #[test]
    fn a_plain_movie_and_junk_are_left_alone() {
        let plain = movie(false);
        let mut m = plain.clone();
        assert!(!fix_head(&mut m));
        assert_eq!(m, plain);
        let mut junk = vec![0xffu8; 300];
        assert!(!fix_head(&mut junk));
        let mut cut = movie(true);
        cut.truncate(60);
        assert!(!fix_head(&mut cut));
    }

    #[test]
    fn the_file_size_is_read_from_content_range() {
        assert_eq!(total_of("bytes 0-262143/3800598"), Some(3800598));
        assert_eq!(total_of("bytes 0-0/*"), None);
        assert_eq!(total_of(""), None);
    }

    #[test]
    fn a_primed_head_stops_unless_someone_wants_the_whole_song() {
        let b = blob(0, 100, false);
        b.st.lock().unwrap().running = true;
        assert!(b.pause_at_head());
        assert!(!b.st.lock().unwrap().running);
        b.st.lock().unwrap().running = true;
        b.st.lock().unwrap().full = true;
        assert!(!b.pause_at_head());
        assert!(b.st.lock().unwrap().running);
    }

    #[test]
    fn an_older_song_gives_way_to_the_one_just_pressed() {
        let b = blob(10, 100, false);
        {
            let mut s = b.st.lock().unwrap();
            s.running = true;
            s.play = true;
            s.gen = 3;
        }
        assert!(!b.yield_to(3));
        assert!(b.yield_to(4));
        let s = b.st.lock().unwrap();
        assert!(!s.running && !s.play);
    }

    #[test]
    fn a_song_with_its_head_on_disk_is_not_starving() {
        assert!(blob(1000, 9_000_000, false).starving());
        assert!(!blob(PRIME, 9_000_000, false).starving());
        assert!(!blob(100, 100, true).starving());
    }

    #[test]
    fn a_complete_blob_answers_without_waiting() {
        let b = blob(100, 100, true);
        assert_eq!(b.total().unwrap(), 100);
        assert_eq!(b.past(0).unwrap(), 100);
    }

    #[test]
    fn a_failed_blob_reports_the_reason() {
        let b = blob(0, 0, false);
        b.settle(Some("upstream 403".into()));
        assert_eq!(b.total().unwrap_err(), "upstream 403");
        assert_eq!(b.past(0).unwrap_err(), "upstream 403");
    }

    #[test]
    fn a_reader_stops_at_the_end_of_its_range() {
        let dir = std::env::temp_dir().join(format!("frostblob{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("x.m4a");
        fs::write(&path, b"0123456789").unwrap();
        let b = Arc::new(Blob {
            path,
            st: Mutex::new(State {
                have: 10,
                total: 10,
                done: true,
                err: None,
                mime: String::new(),
                ..State::default()
            }),
            cv: Condvar::new(),
        });
        let mut out = Vec::new();
        b.reader(2, 6).unwrap().read_to_end(&mut out).unwrap();
        assert_eq!(out, b"2345");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_waiting_reader_wakes_when_bytes_land() {
        let dir = std::env::temp_dir().join(format!("frostgrow{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("y.m4a");
        fs::write(&path, b"ab").unwrap();
        let b = Arc::new(Blob {
            path: path.clone(),
            st: Mutex::new(State {
                have: 0,
                total: 4,
                done: false,
                err: None,
                mime: String::new(),
                ..State::default()
            }),
            cv: Condvar::new(),
        });
        let writer = b.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(120));
            fs::write(&path, b"abcd").unwrap();
            writer.grew(4);
            writer.settle(None);
        });
        let mut out = Vec::new();
        b.reader(0, 4).unwrap().read_to_end(&mut out).unwrap();
        assert_eq!(out, b"abcd");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_stamp_only_counts_when_it_matches_the_file() {
        let dir = std::env::temp_dir().join(format!("froststamp{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        assert!(finished(&dir, "aaaaaaaaaaa").is_none());
        fs::write(body(&dir, "aaaaaaaaaaa"), b"12345").unwrap();
        fs::write(stamp(&dir, "aaaaaaaaaaa"), "2\t5\taudio/mp4\t213.5").unwrap();
        let f = finished(&dir, "aaaaaaaaaaa").unwrap();
        assert_eq!((f.len, f.mime.as_str(), f.dur), (5, "audio/mp4", 213.5));
        fs::write(stamp(&dir, "aaaaaaaaaaa"), "2\t9\taudio/mp4\t213.5").unwrap();
        assert!(finished(&dir, "aaaaaaaaaaa").is_none());
        fs::write(stamp(&dir, "aaaaaaaaaaa"), "5").unwrap();
        assert!(finished(&dir, "aaaaaaaaaaa").is_none());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cached_forget_and_ids_stay_inside_the_cache() {
        let dir = std::env::temp_dir().join(format!("frost-blob-forget-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(body(&dir, "bbbbbbbbbbb"), b"12345").unwrap();
        fs::write(stamp(&dir, "bbbbbbbbbbb"), "2\t5\taudio/mp4\t1.0").unwrap();
        fs::write(dir.join("keep.txt"), b"x").unwrap();
        assert!(cached(&dir, "bbbbbbbbbbb"));
        assert!(!cached(&dir, "../bbbbbbbbbbb"));
        assert_eq!(ids(&dir), vec!["bbbbbbbbbbb".to_string()]);
        assert_eq!(forget(&dir, "..\\keep"), 0);
        assert_eq!(forget(&dir, "bbbbbbbbbbb"), 5);
        assert!(!cached(&dir, "bbbbbbbbbbb") && dir.join("keep.txt").exists());
        fs::remove_dir_all(&dir).ok();
    }
}
