use frost_core::audio::Stream;
use frost_core::download::{self, DlItem, DlTrack, Downloads, DupCheck, Job};
use frost_core::library::{self, LibTrack, Library, Playlist, ScanReport};
use frost_core::model::{Lyrics, Track};
use frost_core::playlist::{self, Format};
use frost_core::search::SearchConfig;
use frost_core::{import, spotify};
use frost_core::{Engine, EngineOptions};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, Window};
use tauri_plugin_dialog::DialogExt;

mod account;
#[cfg(desktop)]
mod mini;
mod sync;
#[cfg(desktop)]
use mini::{Mini, Port};

type Shared = Arc<Engine>;
type Lib = Arc<Library>;
type Dl = Arc<Downloads>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// Lets the webview load local audio and covers through the asset protocol.
fn allow_dirs<'a>(app: &AppHandle, paths: impl Iterator<Item = &'a str>) {
    let scope = app.asset_protocol_scope();
    let dirs: HashSet<&Path> = paths.filter_map(|p| Path::new(p).parent()).collect();
    for d in dirs {
        let _ = scope.allow_directory(d, false);
    }
}

// ---------- existing engine commands ----------

#[tauri::command]
async fn music_search(engine: State<'_, Shared>, query: String) -> Result<Vec<Track>, String> {
    engine
        .search_tracks(&query)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn music_lyrics(
    engine: State<'_, Shared>,
    title: String,
    artist: String,
    vid: String,
    dur: u64,
) -> Result<Option<Lyrics>, String> {
    engine
        .find_lyrics(&title, &artist, &vid, dur)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn audio_base(engine: State<'_, Shared>) -> String {
    engine.audio_base()
}

#[tauri::command]
async fn audio_resolve(engine: State<'_, Shared>, vid: String) -> Result<Stream, String> {
    let got = engine.resolve_audio(&vid).await.map_err(|e| e.to_string());
    frost_core::log::line(
        "warm",
        &format!(
            "{vid} -> {}",
            match &got {
                Ok(s) => format!("ok {:.0}s", s.dur),
                Err(e) => format!("FAILED: {e}"),
            }
        ),
    );
    got
}

#[derive(Serialize)]
struct Playable {
    /// the upload that plays
    vid: String,
    /// "available" (the original), "replaced" (another upload of the same song)
    state: &'static str,
    confidence: i64,
}

/// One replacement search per song at a time: a second request waits and then reads the result.
#[derive(Default)]
struct SourceLocks(
    std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
);

impl SourceLocks {
    fn of(&self, vid: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut m = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if m.len() > 512 {
            m.retain(|_, l| Arc::strong_count(l) > 1);
        }
        m.entry(vid.to_string()).or_default().clone()
    }
}

/// A song found unavailable is not searched again for this long unless the user retries.
const UNAVAILABLE_FOR: i64 = 6 * 3600;

/// Finds where a streamed song plays from. `vid` is the song's identity (its library path or search
/// result id). A stored replacement is used first; an original YouTube no longer serves is replaced
/// by another upload of the same recording (see `matching`), stored with its confidence and a
/// diagnostics report. Errors start with "temporary:" (try again later) or "unavailable:".
#[tauri::command]
#[allow(clippy::too_many_arguments)] // a Tauri command's arguments are its JS parameters
async fn audio_play(
    app: AppHandle,
    engine: State<'_, Shared>,
    lib: State<'_, Lib>,
    locks: State<'_, SourceLocks>,
    vid: String,
    title: String,
    artist: String,
    dur: u64,
    retry: Option<bool>,
) -> Result<Playable, String> {
    use frost_core::audio::Failure;
    use frost_core::library::{now, Source};
    let lock = locks.of(&vid);
    let _held = lock.lock().await;
    let retry = retry.unwrap_or(false);
    let temp = |f: Failure, m: &str| format!("temporary: {} ({m})", f.label());

    let saved = lib.source(&vid).ok().flatten();
    // a finished copy in the streamed-audio cache plays from disk: no resolve, works offline
    if let Ok(data) = app.path().app_data_dir() {
        let dir = data.join("audio");
        match &saved {
            Some(s) if s.state == "replaced" && frost_core::blob::cached(&dir, &s.vid) => {
                return Ok(Playable {
                    vid: s.vid.clone(),
                    state: "replaced",
                    confidence: s.confidence,
                });
            }
            Some(s) if s.state == "replaced" => {}
            _ if frost_core::blob::cached(&dir, &vid) => {
                return Ok(Playable {
                    vid,
                    state: "available",
                    confidence: 100,
                });
            }
            _ => {}
        }
    }
    if let Some(s) = &saved {
        if s.state == "replaced" {
            match engine.try_resolve(&s.vid).await {
                Ok(_) => {
                    let _ = lib.source_checked(&vid);
                    return Ok(Playable {
                        vid: s.vid.clone(),
                        state: "replaced",
                        confidence: s.confidence,
                    });
                }
                Err((f, m)) if !f.permanent() => return Err(temp(f, &m)),
                // the replacement went away too: search again below
                Err(_) => {}
            }
        } else if s.state == "unavailable" && !retry && now() - s.checked < UNAVAILABLE_FOR {
            return Err(format!("unavailable: no playable upload of this song was found ({}). Play it again to retry.", s.failure.replace('_', " ")));
        }
    }

    let failure = match engine.try_resolve(&vid).await {
        Ok(_) => {
            return Ok(Playable {
                vid,
                state: "available",
                confidence: 100,
            })
        }
        Err((f, m)) if !f.permanent() => return Err(temp(f, &m)),
        Err((f, _)) => f,
    };
    let want = frost_core::matching::want_of(&title, &artist, dur);
    let found = engine.discover(&want, &vid).await;
    let report = found.report(&want, failure.label());
    let mut src = Source {
        orig: vid.clone(),
        title: title.clone(),
        artist: artist.clone(),
        dur,
        failure: serde_json::to_value(failure)
            .ok()
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_default(),
        checked: now(),
        report,
        ..Default::default()
    };
    match &found.chosen {
        Some(c) => {
            src.state = "replaced".into();
            src.vid = c.vid.clone();
            src.confidence = c.confidence as i64;
            src.alt_title = c.title.clone();
            src.alt_artist = c.artist.clone();
            src.alt_dur = c.dur;
            src.found = now();
        }
        None => src.state = "unavailable".into(),
    }
    if let Err(e) = lib.put_source(&src) {
        frost_core::log::line("sources", &format!("couldn't save {vid}: {e}"));
    }
    match found.chosen {
        Some(c) => Ok(Playable {
            vid: c.vid,
            state: "replaced",
            confidence: c.confidence as i64,
        }),
        None => Err(format!(
            "unavailable: {}, and no other upload matched this song closely enough.",
            failure.label()
        )),
    }
}

/// Writes every stored replacement and failed search to a text file and opens it.
#[tauri::command]
fn playback_report(app: AppHandle, lib: State<'_, Lib>) -> Result<(), String> {
    let rows = lib.sources().map_err(err)?;
    let mut out = String::from(
        "Frost playback diagnostics: songs whose original upload didn't play, newest first.\n\n",
    );
    if rows.is_empty() {
        out.push_str("Nothing yet: every song played from its original upload.\n");
    }
    for s in rows {
        out.push_str(&format!(
            "== {} — {} [{}]\nState: {}{}\nLast checked: {}\n{}\n",
            s.title,
            s.artist,
            s.orig,
            s.state,
            if s.state == "replaced" {
                format!(
                    " by {} — {} [{}], {}% sure",
                    s.alt_title, s.alt_artist, s.vid, s.confidence
                )
            } else {
                String::new()
            },
            s.checked,
            s.report
        ));
    }
    let p = app
        .path()
        .app_data_dir()
        .map_err(err)?
        .join("playback-report.txt");
    std::fs::write(&p, out).map_err(err)?;
    tauri_plugin_opener::open_path(&p, None::<&str>).map_err(err)
}

#[cfg(desktop)]
#[tauri::command]
fn win_minimize(window: Window) {
    let _ = window.minimize();
}

#[cfg(desktop)]
#[tauri::command]
fn win_toggle_max(window: Window) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[cfg(desktop)]
#[tauri::command]
fn win_close(window: Window) {
    let _ = window.close();
}

#[cfg(desktop)]
#[tauri::command]
fn win_drag(window: Window) {
    let _ = window.start_dragging();
}

// ---------- library ----------

#[tauri::command]
async fn library_all(app: AppHandle, lib: State<'_, Lib>) -> Result<Vec<LibTrack>, String> {
    let lib = lib.inner().clone();
    let rows = tauri::async_runtime::spawn_blocking(move || lib.all())
        .await
        .map_err(err)?
        .map_err(err)?;
    allow_dirs(
        &app,
        rows.iter()
            .filter(|t| t.kind == "file")
            .flat_map(|t| [t.path.as_str(), t.art.as_str()]),
    );
    Ok(rows)
}

#[derive(Clone, Serialize)]
struct ScanProgress {
    dir: String,
    done: usize,
    total: usize,
}

#[tauri::command]
async fn library_scan(
    app: AppHandle,
    lib: State<'_, Lib>,
    dirs: Vec<String>,
    prefer_tags: bool,
) -> Result<ScanReport, String> {
    let lib = lib.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut all = ScanReport::default();
        for d in &dirs {
            let _ = app.asset_protocol_scope().allow_directory(d, true);
            let r = lib
                .scan_dir(Path::new(d), prefer_tags, &|done, total| {
                    let _ = app.emit(
                        "scan",
                        ScanProgress {
                            dir: d.clone(),
                            done,
                            total,
                        },
                    );
                })
                .map_err(err)?;
            all.merge(r);
        }
        save_report(&app, &all);
        Ok(all)
    })
    .await
    .map_err(err)?
}

/// The last import's full report, kept in the data folder so the user can open it from the app.
fn save_report(app: &AppHandle, r: &ScanReport) {
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = std::fs::write(dir.join("last-import-report.txt"), r.text());
    }
}

#[tauri::command]
async fn library_import_files(
    app: AppHandle,
    lib: State<'_, Lib>,
    paths: Vec<String>,
    prefer_tags: bool,
) -> Result<ScanReport, String> {
    let lib = lib.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut r = ScanReport {
            found: paths.len(),
            ..Default::default()
        };
        for p in paths.iter().map(Path::new) {
            match lib.import_file(p, None, "local", prefer_tags) {
                Ok((_, true)) => r.added += 1,
                Ok(_) => {}
                Err(e) => match e.downcast_ref::<library::Unplayable>() {
                    Some(u) => r.note(p, "skipped", u.0.clone()),
                    None => r.note(p, "failed", e.to_string()),
                },
            }
        }
        save_report(&app, &r);
        r
    })
    .await
    .map_err(err)
}

/// Removes songs from the library. Files on disk are never touched. Cached stream audio of a removed
/// song is deleted afterwards, but only when no remaining song plays from the same upload; the rows go
/// first, so a failed file delete leaves an orphan for "Remove unused cache", never a broken song.
#[tauri::command]
fn library_remove(
    app: AppHandle,
    lib: State<'_, Lib>,
    dl: State<'_, Dl>,
    ids: Vec<i64>,
) -> Result<usize, String> {
    let mut vids = Vec::new();
    for id in &ids {
        if let Some(t) = lib.get(*id).map_err(err)? {
            if t.kind == "yt" {
                if let Some(s) = lib.source(&t.path).map_err(err)? {
                    vids.push(s.vid);
                }
                vids.push(t.path);
            }
        }
    }
    let n = lib.remove(&ids).map_err(err)?;
    offline_gc(&app, &lib, &dl);
    if !vids.is_empty() {
        let keep = lib.stream_vids().map_err(err)?;
        let dir = app.path().app_data_dir().map_err(err)?.join("audio");
        for v in vids.iter().filter(|v| !keep.contains(*v)) {
            frost_core::blob::forget(&dir, v);
        }
    }
    Ok(n)
}

#[derive(Serialize)]
struct OffStatus {
    /// device | missing (your files) · saved | downloading | failed | none | cached | online (streamed)
    state: &'static str,
    /// the offline copy, for "saved"
    path: String,
    /// why there is no copy, why it failed, or where the copy came from
    note: String,
    job: u64,
    /// a playlist or a save wants this song offline
    wanted: bool,
    /// kept offline on its own (not only through a playlist)
    kept: bool,
}

/// Where each song can play from without a network. Your files are "device" (or "missing"). A
/// streamed song is "saved" when Frost holds an openly licensed copy of the same recording; else
/// its offline row says downloading, failed or none (no authorized copy exists); with no row it is
/// "cached" (in the temporary stream cache, for now) or "online". Takes `[id, kind, path]`.
#[tauri::command]
fn offline_status(
    app: AppHandle,
    lib: State<'_, Lib>,
    tracks: Vec<(i64, String, String)>,
) -> Result<Vec<OffStatus>, String> {
    let dir = app.path().app_data_dir().map_err(err)?.join("audio");
    Ok(tracks
        .iter()
        .map(|(id, kind, path)| {
            let mut s = OffStatus {
                state: "online",
                path: String::new(),
                note: String::new(),
                job: 0,
                wanted: false,
                kept: false,
            };
            if kind != "yt" {
                s.state = if Path::new(path).is_file() {
                    "device"
                } else {
                    "missing"
                };
                return s;
            }
            let owners = lib.offline_owners(*id).unwrap_or_default();
            s.wanted = !owners.is_empty();
            s.kept = owners.iter().any(|o| o == "save");
            let row = lib.offline_get(*id).ok().flatten();
            if let Some(r) = &row {
                s.note = r.note.clone();
                s.job = r.job;
                match r.state.as_str() {
                    "done" if Path::new(&r.path).is_file() => {
                        s.state = "saved";
                        s.path = r.path.clone();
                        s.note = format!(
                            "“{}” by {} from the Internet Archive ({}), {}% match",
                            r.title, r.artist, r.license, r.confidence
                        );
                        return s;
                    }
                    "done" => {
                        s.state = "failed";
                        s.note = "the offline copy was deleted from disk".into();
                    }
                    "queued" => s.state = "downloading",
                    "failed" => s.state = "failed",
                    _ => s.state = "none",
                }
            }
            let alt = lib
                .source(path)
                .ok()
                .flatten()
                .map(|s| s.vid)
                .unwrap_or_default();
            if (row.is_none() || s.state == "none")
                && (frost_core::blob::cached(&dir, path) || frost_core::blob::cached(&dir, &alt))
            {
                // only the temporary cache has it: it plays offline until the cache drops it
                s.state = "cached";
            }
            s
        })
        .collect())
}

#[derive(Serialize)]
struct Orphans {
    count: usize,
    bytes: u64,
}

/// Cached stream audio that belongs to no library song. `remove` deletes it (the UI confirms first).
#[tauri::command]
fn cache_orphans(app: AppHandle, lib: State<'_, Lib>, remove: bool) -> Result<Orphans, String> {
    let dir = app.path().app_data_dir().map_err(err)?.join("audio");
    let keep = lib.stream_vids().map_err(err)?;
    let mut o = Orphans { count: 0, bytes: 0 };
    for v in frost_core::blob::ids(&dir)
        .into_iter()
        .filter(|v| !keep.contains(v))
    {
        let len = std::fs::metadata(dir.join(format!("{v}.m4a")))
            .map(|m| m.len())
            .unwrap_or(0);
        if remove {
            let freed = frost_core::blob::forget(&dir, &v);
            if freed > 0 {
                o.count += 1;
                o.bytes += freed;
            }
        } else {
            o.count += 1;
            o.bytes += len;
        }
    }
    Ok(o)
}

/// Whether the internet answers: one HEAD request to the public catalogue host, 4 s at most.
/// `navigator.onLine` only knows whether an adapter is up, not whether anything is reachable.
#[tauri::command]
async fn net_check(engine: State<'_, Shared>) -> Result<bool, String> {
    // independent services, so one that is down or blocked isn't mistaken for having no internet;
    // the first answer settles it
    const HOSTS: [&str; 3] = [
        "https://www.gstatic.com/generate_204",
        "https://api.deezer.com/",
        "https://cloudflare.com/cdn-cgi/trace",
    ];
    let mut asks = tokio::task::JoinSet::new();
    for url in HOSTS {
        let rq = engine.http.head(url).timeout(NET_CHECK_TIMEOUT);
        asks.spawn(async move { rq.send().await.is_ok() });
    }
    while let Some(r) = asks.join_next().await {
        if matches!(r, Ok(true)) {
            return Ok(true);
        }
    }
    Ok(false)
}
const NET_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

#[tauri::command]
fn library_duplicates(lib: State<'_, Lib>) -> Result<Vec<Vec<i64>>, String> {
    lib.duplicates().map_err(err)
}

#[tauri::command]
fn track_fav(lib: State<'_, Lib>, id: i64, fav: bool) -> Result<(), String> {
    lib.set_fav(id, fav).map_err(err)
}

#[tauri::command]
fn track_played(lib: State<'_, Lib>, id: i64) -> Result<(), String> {
    lib.played(id).map_err(err)
}

#[tauri::command]
fn track_remote(
    app: AppHandle,
    lib: State<'_, Lib>,
    engine: State<'_, Shared>,
    track: Track,
) -> Result<LibTrack, String> {
    if !frost_core::audio::valid_id(&track.vid) {
        return Err("bad video id".into());
    }
    let t = lib
        .upsert_remote(
            &track.vid,
            &track.title,
            &track.artist,
            track.dur,
            &track.thumb,
        )
        .map_err(err)?;
    thumbs_run(&app, &lib, &engine.http);
    Ok(t)
}

// ---------- covers of streamed songs, kept on disk so they show offline ----------

/// Image hosts a streamed song's cover may come from; nothing else is fetched.
const THUMB_HOSTS: [&str; 7] = [
    "https://i.ytimg.com/",
    "https://i9.ytimg.com/",
    "https://lh3.googleusercontent.com/",
    "https://cdn-images.dzcdn.net/",
    "https://e-cdns-images.dzcdn.net/",
    "https://is1-ssl.mzstatic.com/",
    "https://archive.org/",
];

fn thumb_file(art_dir: &Path, vid: &str) -> PathBuf {
    art_dir.join(format!("yt-{vid}.jpg"))
}

static THUMBS_BUSY: AtomicBool = AtomicBool::new(false);
static THUMBS_AGAIN: AtomicBool = AtomicBool::new(false);

/// Saves the cover of every streamed song that has none on disk yet (one pass at a time). Each
/// saved cover is announced with a `thumb` event carrying the video id.
fn thumbs_run(app: &AppHandle, lib: &Lib, http: &frost_core::reqwest::Client) {
    if THUMBS_BUSY.swap(true, Ordering::SeqCst) {
        THUMBS_AGAIN.store(true, Ordering::SeqCst);
        return;
    }
    let (app, lib, http) = (app.clone(), lib.clone(), http.clone());
    tauri::async_runtime::spawn(async move {
        loop {
            THUMBS_AGAIN.store(false, Ordering::SeqCst);
            let rows = lib.all().unwrap_or_default();
            let mut misses = 0;
            for t in rows.iter().filter(|t| t.kind == "yt") {
                let out = thumb_file(lib.art_dir(), &t.path);
                if out.exists() || !frost_core::audio::valid_id(&t.path) {
                    continue;
                }
                // a cover from an unknown host (a proxy mirror) is replaced by YouTube's own
                let url = if THUMB_HOSTS.iter().any(|h| t.art.starts_with(h)) {
                    t.art.clone()
                } else {
                    format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", t.path)
                };
                match fetch_thumb(&http, &url).await {
                    Some(bytes) => {
                        let tmp = out.with_extension("part");
                        if std::fs::write(&tmp, &bytes).is_ok()
                            && std::fs::rename(&tmp, &out).is_ok()
                        {
                            let _ = app.emit("thumb", (&t.path, out.to_string_lossy()));
                        }
                    }
                    // offline or blocked: stop after a few, the next pass tries again
                    None => {
                        misses += 1;
                        if misses >= 3 {
                            break;
                        }
                    }
                }
            }
            if !THUMBS_AGAIN.load(Ordering::SeqCst) {
                break;
            }
        }
        THUMBS_BUSY.store(false, Ordering::SeqCst);
    });
}

async fn fetch_thumb(http: &frost_core::reqwest::Client, url: &str) -> Option<Vec<u8>> {
    let r = http
        .get(url)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let image = r
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("image/"));
    let bytes = r.bytes().await.ok()?;
    (image && !bytes.is_empty() && bytes.len() < 3 * 1024 * 1024).then(|| bytes.to_vec())
}

/// Covers on disk, by video id: the full path of each.
#[tauri::command]
fn thumbs_cached(lib: State<'_, Lib>) -> std::collections::HashMap<String, String> {
    std::fs::read_dir(lib.art_dir())
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let n = e.file_name().into_string().ok()?;
                    let vid = n.strip_prefix("yt-")?.strip_suffix(".jpg")?.to_string();
                    Some((vid, e.path().to_string_lossy().into_owned()))
                })
                .collect()
        })
        .unwrap_or_default()
}

// ---------- playlists ----------

#[tauri::command]
fn playlist_list(lib: State<'_, Lib>) -> Result<Vec<Playlist>, String> {
    lib.playlists().map_err(err)
}

#[tauri::command]
fn playlist_create(lib: State<'_, Lib>, name: String, tracks: Vec<i64>) -> Result<i64, String> {
    lib.playlist_create(&name, &tracks).map_err(err)
}

#[tauri::command]
fn playlist_rename(lib: State<'_, Lib>, id: i64, name: String) -> Result<(), String> {
    lib.playlist_rename(id, &name).map_err(err)
}

#[tauri::command]
fn playlist_delete(
    app: AppHandle,
    lib: State<'_, Lib>,
    dl: State<'_, Dl>,
    id: i64,
) -> Result<(), String> {
    lib.playlist_delete(id).map_err(err)?;
    offline_gc(&app, &lib, &dl);
    Ok(())
}

#[tauri::command]
fn playlist_set(
    app: AppHandle,
    lib: State<'_, Lib>,
    dl: State<'_, Dl>,
    engine: State<'_, Shared>,
    id: i64,
    tracks: Vec<i64>,
) -> Result<(), String> {
    lib.playlist_set(id, &tracks).map_err(err)?;
    offline_gc(&app, &lib, &dl);
    if lib.offline_lists().map_err(err)?.contains(&id) {
        offline_run(&app, &lib, &dl, &engine);
    }
    Ok(())
}

// ---------- offline copies (frost-core/src/offline.rs) ----------

fn offline_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(err)?.join("offline"))
}

/// Deletes the offline copies no playlist or save needs any more. The rows are already gone
/// (committed); only files inside Frost's offline folder are ever deleted.
fn offline_gc(app: &AppHandle, lib: &Library, dl: &Dl) {
    let Ok(gone) = lib.offline_collect() else {
        return;
    };
    let Ok(dir) = offline_dir(app) else { return };
    let root = std::fs::canonicalize(&dir).unwrap_or(dir);
    for f in gone {
        if f.state == "queued" && f.job > 0 {
            dl.cancel(f.job);
        }
        if f.path.is_empty() {
            continue;
        }
        match std::fs::canonicalize(&f.path) {
            Ok(p) if p.starts_with(&root) && p.parent() == Some(root.as_path()) => {
                let _ = std::fs::remove_file(p);
            }
            _ => frost_core::log::line(
                "offline",
                &format!("kept {} (not in the offline folder)", f.path),
            ),
        }
    }
}

static OFFLINE_BUSY: AtomicBool = AtomicBool::new(false);
static OFFLINE_AGAIN: AtomicBool = AtomicBool::new(false);

/// Looks for an authorized copy of every wanted song that has none yet, and downloads it. One run
/// at a time; a request during a run makes it go round once more.
fn offline_run(app: &AppHandle, lib: &Lib, dl: &Dl, engine: &Shared) {
    if OFFLINE_BUSY.swap(true, Ordering::SeqCst) {
        OFFLINE_AGAIN.store(true, Ordering::SeqCst);
        return;
    }
    let (app, lib, dl, engine) = (app.clone(), lib.clone(), dl.clone(), engine.clone());
    tauri::async_runtime::spawn(async move {
        loop {
            OFFLINE_AGAIN.store(false, Ordering::SeqCst);
            offline_pass(&app, &lib, &dl, &engine).await;
            if !OFFLINE_AGAIN.load(Ordering::SeqCst) {
                break;
            }
        }
        OFFLINE_BUSY.store(false, Ordering::SeqCst);
    });
}

async fn offline_pass(app: &AppHandle, lib: &Lib, dl: &Dl, engine: &Shared) {
    use frost_core::library::{now, OfflineFile};
    use frost_core::offline::Found;
    let Ok(dir) = offline_dir(app) else { return };
    let jobs = dl.list();
    for id in lib.offline_wanted().unwrap_or_default() {
        let Ok(Some(t)) = lib.get(id) else { continue };
        let row = lib.offline_get(id).ok().flatten();
        let fresh = |r: &OfflineFile| now() - r.checked < 7 * 86400;
        let busy = |job: u64| {
            jobs.iter().any(|j| {
                j.id == job && matches!(j.state.as_str(), "queued" | "downloading" | "paused")
            })
        };
        match &row {
            Some(r) if r.state == "done" && Path::new(&r.path).is_file() => continue,
            Some(r) if r.state == "queued" && busy(r.job) => continue,
            Some(r) if r.state == "none" && fresh(r) => continue,
            _ => {}
        }
        let want = frost_core::matching::want_of(&t.title, &t.artist, t.dur);
        let mut out = OfflineFile {
            track: id,
            checked: now(),
            ..Default::default()
        };
        match frost_core::offline::find(&engine.http, &want).await {
            Ok(Found::Copy(b)) => {
                let (c, j) = *b;
                out.state = "queued".into();
                out.source = c.url.clone();
                out.license = c.license.clone();
                out.title = c.title.clone();
                out.artist = c.artist.clone();
                out.dur = c.dur;
                out.confidence = j.confidence as i64;
                out.note = j.why.clone();
                // the row exists before the job, so a fast finish finds it; the job id is then set
                // only while the row is still queued, so a finished result is never overwritten
                let _ = lib.offline_put(&out);
                match dl.enqueue_offline(c, &dir.to_string_lossy(), id) {
                    Ok(job) => {
                        let _ = lib.offline_set_job(id, job.id);
                    }
                    Err(e) => {
                        out.state = "failed".into();
                        out.note = e.to_string();
                        let _ = lib.offline_put(&out);
                    }
                }
                let _ = app.emit("offline", id);
                continue;
            }
            Ok(Found::None(why)) => {
                out.state = "none".into();
                out.note = why;
            }
            Err(e) => {
                out.state = "failed".into();
                out.note = format!("couldn't search the Internet Archive: {e}");
            }
        }
        let _ = lib.offline_put(&out);
        let _ = app.emit("offline", id);
    }
    // songs that lost their last owner while this pass searched
    offline_gc(app, lib, dl);
    let _ = app.emit("offline", 0);
}

#[tauri::command]
fn offline_playlist(
    app: AppHandle,
    lib: State<'_, Lib>,
    dl: State<'_, Dl>,
    engine: State<'_, Shared>,
    id: i64,
    on: bool,
) -> Result<(), String> {
    lib.offline_list_set(id, on).map_err(err)?;
    offline_gc(&app, &lib, &dl);
    if on {
        offline_run(&app, &lib, &dl, &engine);
    }
    Ok(())
}

/// Keeps one streamed song offline on its own (or stops).
#[tauri::command]
fn offline_keep(
    app: AppHandle,
    lib: State<'_, Lib>,
    dl: State<'_, Dl>,
    engine: State<'_, Shared>,
    id: i64,
    on: bool,
) -> Result<(), String> {
    lib.offline_keep(id, on).map_err(err)?;
    offline_gc(&app, &lib, &dl);
    if on {
        offline_run(&app, &lib, &dl, &engine);
    }
    Ok(())
}

/// Searches again for songs that failed or had no copy (a "Retry" in the UI).
#[tauri::command]
fn offline_retry(
    app: AppHandle,
    lib: State<'_, Lib>,
    dl: State<'_, Dl>,
    engine: State<'_, Shared>,
    ids: Vec<i64>,
) -> Result<(), String> {
    for id in ids {
        if let Some(mut r) = lib.offline_get(id).map_err(err)? {
            if r.state != "done" {
                r.checked = 0;
                r.state = "failed".into();
                lib.offline_put(&r).map_err(err)?;
            }
        }
    }
    offline_run(&app, &lib, &dl, &engine);
    Ok(())
}

#[tauri::command]
fn offline_lists(lib: State<'_, Lib>) -> Result<Vec<i64>, String> {
    lib.offline_lists().map_err(err)
}

// ---------- universal import ----------

#[derive(Default)]
struct ImportCancel(Arc<AtomicBool>);

/// `kind` is "url", "text" (pasted) or "file" (a path from the picker or a drop).
#[tauri::command]
async fn import_analyze(
    engine: State<'_, Shared>,
    auth: State<'_, SpotifyAuth>,
    kind: String,
    value: String,
) -> Result<Vec<import::Parsed>, String> {
    match kind.as_str() {
        "url" => {
            // with a Spotify sign-in, Spotify links are read through Spotify's own API
            if let Some((what, id)) = spotify::link(&value) {
                if let Some(token) = spotify_token(&engine, &auth).await? {
                    return match spotify::fetch(&engine.http, spotify::API, &token, what, &id).await {
                        Ok(p) => Ok(vec![p]),
                        Err(e) => Ok(vec![import::Parsed {
                            source: "spotify".into(),
                            label: "Spotify".into(),
                            help: format!("{e} You can still import it from a file: request your data at spotify.com/account/privacy (Playlist1.json) or export the playlist to CSV, then drop the file here."),
                            ..Default::default()
                        }]),
                    };
                }
            }
            import::from_url(&engine, &value).await.map_err(err)
        }
        "text" => import::from_text(&value, "", Path::new(".")).map_err(err),
        "file" => {
            let p = PathBuf::from(&value);
            let meta = std::fs::metadata(&p).map_err(err)?;
            if meta.len() > 64 << 20 {
                return Err("that file is too large to be a playlist".into());
            }
            let bytes = std::fs::read(&p).map_err(err)?;
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            import::from_text(
                &import::decode(&bytes),
                name,
                p.parent().unwrap_or(Path::new(".")),
            )
            .map_err(err)
        }
        _ => Err("unknown import kind".into()),
    }
}

#[tauri::command]
async fn import_match(
    app: AppHandle,
    engine: State<'_, Shared>,
    lib: State<'_, Lib>,
    cancel: State<'_, ImportCancel>,
    tracks: Vec<import::ITrack>,
) -> Result<Vec<import::Match>, String> {
    cancel.0.store(false, Ordering::Relaxed);
    let emit = app.clone();
    let out = import::match_all(
        engine.inner().clone(),
        lib.inner().clone(),
        tracks,
        cancel.0.clone(),
        Arc::new(move |t: &import::Tally| {
            let _ = emit.emit("import", *t);
        }),
    )
    .await;
    // files matched by path were just added to the library; let the webview load them
    let lib = lib.inner().clone();
    let paths: Vec<String> = out
        .iter()
        .filter(|m| m.note == "file")
        .filter_map(|m| m.lib_id.and_then(|id| lib.get(id).ok().flatten()))
        .flat_map(|t| [t.path, t.art])
        .collect();
    allow_dirs(&app, paths.iter().map(String::as_str));
    Ok(out)
}

#[tauri::command]
fn import_cancel(cancel: State<'_, ImportCancel>) {
    cancel.0.store(true, Ordering::Relaxed);
}

/// The Spotify sign-in for this session. Memory only: closing Frost signs out.
#[derive(Default)]
struct SpotifyAuth(tokio::sync::Mutex<Option<spotify::Token>>);

/// A usable access token, refreshed when it is about to expire; None when not signed in.
async fn spotify_token(engine: &Engine, auth: &SpotifyAuth) -> Result<Option<String>, String> {
    let mut g = auth.0.lock().await;
    let Some(t) = g.as_ref() else { return Ok(None) };
    if !t.fresh() {
        match spotify::refresh(&engine.http, spotify::ACCOUNTS, t).await {
            Ok(n) => *g = Some(n),
            Err(_) => {
                *g = None;
                return Err("The Spotify sign-in expired. Sign in to Spotify again.".into());
            }
        }
    }
    Ok(g.as_ref().map(|t| t.access.clone()))
}

/// Opens Spotify's sign-in page in the browser and waits (up to 3 minutes) for it to come back.
#[tauri::command]
async fn spotify_connect(
    engine: State<'_, Shared>,
    auth: State<'_, SpotifyAuth>,
    client_id: String,
) -> Result<(), String> {
    let client_id = client_id.trim().to_string();
    if !spotify::valid_client_id(&client_id) {
        return Err("That isn't a Spotify Client ID: it is the 32-character code shown on your app's page in the Spotify developer dashboard.".into());
    }
    let verifier = spotify::random_token(64).map_err(err)?;
    let state = spotify::random_token(16).map_err(err)?;
    let (server, redirect) = spotify::listen().map_err(err)?;
    let url = spotify::authorize_url(
        &client_id,
        &redirect,
        &state,
        &spotify::challenge(&verifier),
    );
    tauri_plugin_opener::open_url(&url, None::<&str>).map_err(err)?;
    let code = tauri::async_runtime::spawn_blocking(move || {
        spotify::wait_for_code(&server, &state, std::time::Duration::from_secs(180))
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    let t = spotify::exchange(
        &engine.http,
        spotify::ACCOUNTS,
        &client_id,
        &code,
        &verifier,
        &redirect,
    )
    .await
    .map_err(err)?;
    *auth.0.lock().await = Some(t);
    Ok(())
}

#[tauri::command]
async fn spotify_status(auth: State<'_, SpotifyAuth>) -> Result<bool, String> {
    Ok(auth.0.lock().await.is_some())
}

#[tauri::command]
async fn spotify_disconnect(auth: State<'_, SpotifyAuth>) -> Result<(), String> {
    *auth.0.lock().await = None;
    Ok(())
}

// ---------- catalogue (Deezer + Apple RSS) ----------

#[tauri::command]
async fn catalog_get(
    engine: State<'_, Shared>,
    url: String,
    fresh: Option<bool>,
) -> Result<serde_json::Value, String> {
    frost_core::catalog::fetch(&engine.http, &engine.cache, &url, fresh.unwrap_or(false))
        .await
        .map_err(err)
}

/// Finds something playable for a catalogue track: the library first, then a stream.
#[tauri::command]
async fn catalog_resolve(
    engine: State<'_, Shared>,
    lib: State<'_, Lib>,
    track: import::ITrack,
) -> Result<import::Match, String> {
    let lib = lib.inner().clone();
    let rows = {
        let l = lib.clone();
        tauri::async_runtime::spawn_blocking(move || l.all())
            .await
            .map_err(err)?
            .map_err(err)?
    };
    Ok(import::match_one(&engine, &lib, &rows, track).await)
}

/// A `.lrc` (or `.txt`) next to a library file, for songs whose lyrics live on disk.
#[tauri::command]
async fn lyrics_local(lib: State<'_, Lib>, path: String) -> Result<Option<String>, String> {
    if lib.by_path(&path).map_err(err)?.is_none() {
        return Err("not a library file".into());
    }
    for ext in ["lrc", "txt"] {
        let p = Path::new(&path).with_extension(ext);
        if let Ok(meta) = std::fs::metadata(&p) {
            if meta.is_file() && meta.len() < 512 * 1024 {
                let bytes = std::fs::read(&p).map_err(err)?;
                return Ok(Some(import::decode(&bytes)));
            }
        }
    }
    Ok(frost_core::library::embedded_lyrics(Path::new(&path)))
}

#[tauri::command]
fn library_clear_history(lib: State<'_, Lib>) -> Result<(), String> {
    lib.clear_history().map_err(err)
}

/// `path` comes from the save dialog, which already asked before replacing an existing file.
#[tauri::command]
fn playlist_export(lib: State<'_, Lib>, id: i64, path: String) -> Result<usize, String> {
    let p = Path::new(&path);
    let fmt = Format::from_path(p).ok_or("pick .m3u, .m3u8, .pls or .json")?;
    let pl = lib
        .playlists()
        .map_err(err)?
        .into_iter()
        .find(|x| x.id == id)
        .ok_or("no such playlist")?;
    let tracks: Vec<LibTrack> = pl
        .tracks
        .iter()
        .filter_map(|t| lib.get(*t).ok().flatten())
        .collect();
    std::fs::write(p, playlist::write(&pl.name, &tracks, fmt)).map_err(err)?;
    Ok(tracks.len())
}

// ---------- state ----------

#[tauri::command]
fn state_get(lib: State<'_, Lib>, key: String) -> Result<Option<String>, String> {
    lib.state_get(&key).map_err(err)
}

#[tauri::command]
fn state_set(lib: State<'_, Lib>, key: String, value: String) -> Result<(), String> {
    if value.len() > 8 * 1024 * 1024 {
        return Err("value too large".into());
    }
    lib.state_set(&key, &value).map_err(err)
}

// ---------- dialogs ----------

/// Desktop dialogs sit on top of Frost's window; phones have no parent window to attach to.
trait OnTopOf: Sized {
    fn on_top_of(self, window: &Window) -> Self;
}

impl OnTopOf for tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    #[cfg(desktop)]
    fn on_top_of(self, window: &Window) -> Self {
        self.set_parent(window)
    }
    #[cfg(mobile)]
    fn on_top_of(self, _: &Window) -> Self {
        self
    }
}

#[cfg(desktop)]
#[tauri::command]
async fn pick_folder(window: Window) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .on_top_of(&window)
            .blocking_pick_folder()
            .and_then(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(err)
}

/// Phones have no folder picker; the page shows this message.
#[cfg(mobile)]
#[tauri::command]
async fn pick_folder() -> Result<Option<String>, String> {
    Err("Choosing a folder isn't available on phones. Use Add files instead.".into())
}

#[tauri::command]
async fn pick_files(window: Window, kind: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let d = window.dialog().file().on_top_of(&window);
        let d = if kind == "playlist" {
            d.add_filter(
                "Playlists and exports",
                &[
                    "m3u", "m3u8", "pls", "xspf", "json", "csv", "tsv", "txt", "xml",
                ],
            )
            .add_filter("All files", &["*"])
        } else {
            d.add_filter("Audio", library::AUDIO_EXTS)
        };
        d.blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    })
    .await
    .map_err(err)
}

#[tauri::command]
async fn pick_save(window: Window, name: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .on_top_of(&window)
            .set_file_name(name)
            .add_filter("M3U8 playlist", &["m3u8"])
            .add_filter("M3U playlist", &["m3u"])
            .add_filter("PLS playlist", &["pls"])
            .add_filter("Frost playlist", &["json"])
            .blocking_save_file()
            .and_then(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(err)
}

#[tauri::command]
fn reveal(path: String) -> Result<(), String> {
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(err)
}

// ---------- downloads ----------

#[tauri::command]
async fn dl_search(engine: State<'_, Shared>, query: String) -> Result<Vec<DlItem>, String> {
    download::search(&engine.http, &query).await.map_err(err)
}

#[tauri::command]
async fn dl_item(engine: State<'_, Shared>, id: String) -> Result<Vec<DlTrack>, String> {
    download::item(&engine.http, &id).await.map_err(err)
}

#[tauri::command]
fn dl_list(dl: State<'_, Dl>) -> Vec<Job> {
    dl.list()
}

#[tauri::command]
fn dl_check(dl: State<'_, Dl>, track: DlTrack, dest: String) -> DupCheck {
    dl.check(&track, &dest)
}

#[tauri::command]
fn dl_enqueue(
    app: AppHandle,
    dl: State<'_, Dl>,
    track: DlTrack,
    dest: String,
) -> Result<Job, String> {
    let _ = app.asset_protocol_scope().allow_directory(&dest, true);
    dl.enqueue(track, &dest).map_err(err)
}

#[tauri::command]
fn dl_pause(dl: State<'_, Dl>, id: u64) {
    dl.pause(id)
}

#[tauri::command]
fn dl_resume(dl: State<'_, Dl>, id: u64) {
    dl.resume(id)
}

#[tauri::command]
fn dl_cancel(dl: State<'_, Dl>, id: u64) {
    dl.cancel(id)
}

#[tauri::command]
fn dl_clear(dl: State<'_, Dl>, id: Option<u64>) {
    dl.clear(id)
}

#[tauri::command]
fn dl_limit(dl: State<'_, Dl>, n: usize) {
    dl.set_limit(n)
}

// ---------- app ----------

fn dir_size(p: &Path) -> u64 {
    std::fs::read_dir(p)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| e.metadata().ok())
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}

#[derive(Serialize)]
struct AppInfo {
    version: String,
    data_dir: String,
    music_dir: String,
    streaming: bool,
    stream_cache: u64,
    offline_size: u64,
    art_cache: u64,
    /// set when the library file couldn't be read and was moved aside at startup
    recovered: String,
}

/// Where a damaged library file was moved at startup, if that happened.
struct Recovered(String);

#[tauri::command]
fn app_info(
    app: AppHandle,
    engine: State<'_, Shared>,
    lib: State<'_, Lib>,
    rec: State<'_, Recovered>,
) -> AppInfo {
    let data = app.path().app_data_dir().unwrap_or_default();
    AppInfo {
        version: app.package_info().version.to_string(),
        music_dir: app
            .path()
            .audio_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        streaming: engine.audio.is_some(),
        stream_cache: dir_size(&data.join("audio")),
        offline_size: dir_size(&data.join("offline")),
        art_cache: dir_size(lib.art_dir()),
        data_dir: data.to_string_lossy().into_owned(),
        recovered: rec.0.clone(),
    }
}

/// Opens the last import report (a text file in the data folder) in the default editor.
#[tauri::command]
fn import_report(app: AppHandle) -> Result<(), String> {
    let p = app
        .path()
        .app_data_dir()
        .map_err(err)?
        .join("last-import-report.txt");
    if !p.is_file() {
        return Err("no import has been run yet".into());
    }
    tauri_plugin_opener::open_path(&p, None::<&str>).map_err(err)
}

/// Why a library file can't play (missing, unsupported format or codec, damaged), or `None` if it should.
#[tauri::command]
fn media_check(path: String) -> Option<String> {
    library::playability(Path::new(&path)).err()
}

// ---------- updates (GitHub Releases, signed; see README › Releases and updates) ----------

#[cfg(desktop)]
#[derive(Serialize)]
struct UpdateInfo {
    version: String,
    notes: String,
    date: String,
}

/// The release found by the last check, kept so Install uses exactly what the user was shown.
#[cfg(desktop)]
#[derive(Default)]
struct PendingUpdate(std::sync::Mutex<Option<tauri_plugin_updater::Update>>);

#[cfg(desktop)]
#[tauri::command]
async fn update_check(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<Option<UpdateInfo>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let found = app.updater().map_err(err)?.check().await.map_err(err)?;
    let info = found.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        notes: u.body.clone().unwrap_or_default(),
        date: u.date.map(|d| d.to_string()).unwrap_or_default(),
    });
    *pending.0.lock().unwrap_or_else(|p| p.into_inner()) = found;
    Ok(info)
}

/// Second trusted updater key. Its private half is kept offline, apart from the main key, so losing
/// either one still leaves a key that installed copies accept (README › Releases and updates).
#[cfg(desktop)]
const BACKUP_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDlFMDIxMzk3RUJCREI1RDcKUldUWHRiM3JseE1DbmdRbkFlYnRVc1BxM2tTV0gvNHZnd0pDLzJsdzFkenBRZmlxdENxSHREQXcK";

#[cfg(desktop)]
fn bad_signature(e: &tauri_plugin_updater::Error) -> bool {
    use tauri_plugin_updater::Error as E;
    matches!(e, E::Minisign(_) | E::SignatureUtf8(_))
}

#[cfg(desktop)]
async fn download_install(
    app: &AppHandle,
    up: &tauri_plugin_updater::Update,
) -> tauri_plugin_updater::Result<()> {
    let h = app.clone();
    let mut got = 0usize;
    up.download_and_install(
        move |n, total| {
            got += n;
            let _ = h.emit("update-progress", (got, total));
        },
        || {},
    )
    .await
}

/// Downloads the update with progress events, verifies its signature against the keys built into
/// Frost (main, then backup; an unsigned or tampered file is rejected before anything runs), then
/// hands over to the installer, which replaces the app and starts it again. User data in %APPDATA%
/// is never touched. If neither key verifies it, the error starts with "signature:" and the UI offers
/// the release page instead, so an install is never stranded.
#[cfg(desktop)]
#[tauri::command]
async fn update_install(app: AppHandle, pending: State<'_, PendingUpdate>) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    let up = pending
        .0
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
        .ok_or("no update is ready: check for updates again")?;
    match download_install(&app, &up).await {
        Err(e) if bad_signature(&e) => {
            let alt = app
                .updater_builder()
                .pubkey(BACKUP_PUBKEY)
                .build()
                .map_err(err)?
                .check()
                .await
                .map_err(err)?
                .ok_or("the update is no longer offered")?;
            download_install(&app, &alt).await.map_err(|e| {
                if bad_signature(&e) {
                    format!("signature: {e}")
                } else {
                    err(e)
                }
            })
        }
        r => r.map_err(err),
    }
}

#[derive(Serialize)]
struct EngineStatus {
    state: &'static str,
    problem: Option<String>,
}

/// Whether Frost's own yt-dlp (only needed for online sources) is ready, still downloading, or missing.
#[tauri::command]
fn engine_status(engine: State<'_, Shared>) -> EngineStatus {
    let (state, problem) = engine.resolver.status();
    EngineStatus { state, problem }
}

/// Settings › Repair: download and verify a fresh copy; the current one keeps working meanwhile.
#[tauri::command]
fn engine_repair(app: AppHandle, engine: State<'_, Shared>) {
    if let Ok(dir) = app.path().app_data_dir() {
        engine.resolver.provision(dir);
    }
}

/// `what` is `stream` (cached streamed audio) or `art` (extracted covers). Files in use are skipped.
#[tauri::command]
fn cache_clear(app: AppHandle, lib: State<'_, Lib>, what: String) -> Result<u64, String> {
    match what.as_str() {
        "art" => lib.clear_art().map_err(err),
        "stream" => {
            let dir = app.path().app_data_dir().map_err(err)?.join("audio");
            let mut freed = 0;
            for e in std::fs::read_dir(&dir).map_err(err)?.flatten() {
                let len = e.metadata().map(|m| m.len()).unwrap_or(0);
                if std::fs::remove_file(e.path()).is_ok() {
                    freed += len;
                }
            }
            Ok(freed)
        }
        _ => Err("unknown cache".into()),
    }
}

// ---------- boot ----------

fn urlish(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b':' | b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// A stable port keeps the page origin (and its localStorage lyrics cache) the same between launches.
const PREFERRED_PORT: u16 = 47831;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // a panic in a command is logged (message and place only) instead of vanishing
    std::panic::set_hook(Box::new(|p| frost_core::log::line("panic", &p.to_string())));
    #[cfg(desktop)]
    let port = if portpicker::is_free(PREFERRED_PORT) {
        PREFERRED_PORT
    } else {
        portpicker::pick_unused_port().unwrap_or(1430)
    };
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());
    // the updater, the page server and the floating player are desktop-only; phones load the page
    // bundled in the app and update through their store
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_localhost::Builder::new(port).build());
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_frost_player::init());
    builder
        .setup(move |app| {
            let dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir());
            std::fs::create_dir_all(&dir).ok();
            account::init(&dir);
            let cache_path = dir.join("frost-cache.sqlite");
            let engine = Engine::with_options(
                &cache_path,
                EngineOptions {
                    config: SearchConfig::default(),
                    provision: true,
                    data_dir: dir.clone(),
                },
            )
            .map_err(|e| format!("engine init: {e}"))?;
            engine.resolver.maybe_update();
            let http = engine.http.clone();
            app.manage(Arc::new(engine));

            let (lib, aside) =
                Library::open_or_recover(&dir.join("frost-library.sqlite"), dir.join("art"))
                    .map_err(|e| format!("library init: {e}"))?;
            if let Some(a) = &aside {
                frost_core::log::line(
                    "boot",
                    &format!("library unreadable, moved to {}", a.display()),
                );
            }
            app.manage(Recovered(
                aside
                    .map(|a| a.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            ));
            // iOS gives the app a new container path with every update: the files move along, so the
            // stored paths must too
            #[cfg(target_os = "ios")]
            if let Some(home) = app
                .path()
                .document_dir()
                .ok()
                .and_then(|d| d.parent().map(Path::to_path_buf))
            {
                if let Err(e) = lib.follow_container(&home.to_string_lossy()) {
                    frost_core::log::line("boot", &format!("container paths: {e}"));
                }
            }
            let lib = Arc::new(lib);
            let _ = app
                .asset_protocol_scope()
                .allow_directory(lib.art_dir(), false);
            if let Ok(d) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all(d.join("offline"));
                let _ = app
                    .asset_protocol_scope()
                    .allow_directory(d.join("offline"), false);
            }
            let handle = app.handle().clone();
            // covers of streamed songs, saved for offline use (needs a runtime: spawned once running)
            thumbs_run(app.handle(), &lib, &http);
            let dl = Downloads::new(
                http,
                lib.clone(),
                Arc::new(move |j: &Job| {
                    let _ = handle.emit("dl", j);
                }),
                {
                    let tauri::async_runtime::RuntimeHandle::Tokio(h) =
                        tauri::async_runtime::handle();
                    h
                },
            );
            app.manage(lib);
            app.manage(dl);
            app.manage(ImportCancel::default());
            app.manage(SpotifyAuth::default());
            #[cfg(desktop)]
            {
                app.manage(Port(port));
                app.manage(PendingUpdate::default());
                app.manage(Mini::default());
            }
            app.manage(SourceLocks::default());
            app.manage(Arc::new(sync::SyncState::default()));
            sync::start(app.handle().clone());

            #[cfg(desktop)]
            {
                let base = app.state::<Shared>().audio_base();
                let url = format!("http://localhost:{port}/index.html?audio={}", urlish(&base))
                    .parse()
                    .unwrap();
                frost_core::log::line(
                    "boot",
                    &format!("window url carries audio base: {:?}", base),
                );
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                    .title("Frost Music Player")
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(880.0, 560.0)
                    .decorations(false)
                    .center()
                    .build()?;
            }
            // phones: the page bundled in the app; it asks for the audio server's address itself
            #[cfg(mobile)]
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into())).build()?;
            Ok(())
        })
        // playback lives in the main window: when it goes, the floating player goes with it
        .on_window_event(|w, e| {
            #[cfg(desktop)]
            mini::on_event(w, e);
            if w.label() == "main" && matches!(e, tauri::WindowEvent::Destroyed) {
                w.app_handle().exit(0);
            }
        })
        .invoke_handler(tauri::generate_handler![
            music_search,
            music_lyrics,
            audio_base,
            audio_resolve,
            #[cfg(desktop)]
            win_minimize,
            #[cfg(desktop)]
            win_toggle_max,
            #[cfg(desktop)]
            win_close,
            #[cfg(desktop)]
            win_drag,
            library_all,
            library_scan,
            library_import_files,
            library_remove,
            offline_status,
            cache_orphans,
            net_check,
            offline_playlist,
            offline_keep,
            offline_retry,
            offline_lists,
            thumbs_cached,
            library_duplicates,
            track_fav,
            track_played,
            track_remote,
            playlist_list,
            playlist_create,
            playlist_rename,
            playlist_delete,
            playlist_set,
            playlist_export,
            state_get,
            state_set,
            pick_folder,
            pick_files,
            pick_save,
            reveal,
            dl_search,
            dl_item,
            dl_list,
            dl_check,
            dl_enqueue,
            dl_pause,
            dl_resume,
            dl_cancel,
            dl_clear,
            dl_limit,
            app_info,
            cache_clear,
            import_analyze,
            import_match,
            import_cancel,
            spotify_connect,
            spotify_status,
            spotify_disconnect,
            account::account_status,
            account::account_set_server,
            account::account_register,
            account::account_login,
            account::account_recover,
            account::account_logout,
            account::account_sessions,
            account::account_revoke,
            account::account_revoke_others,
            account::account_admin_users,
            account::account_admin_act,
            account::account_change_password,
            account::account_new_recovery,
            account::account_delete,
            sync::sync_status,
            sync::sync_set_enabled,
            sync::sync_now,
            catalog_get,
            catalog_resolve,
            lyrics_local,
            library_clear_history,
            #[cfg(desktop)]
            mini::mini_open,
            #[cfg(desktop)]
            mini::mini_config,
            engine_status,
            engine_repair,
            media_check,
            #[cfg(desktop)]
            update_check,
            #[cfg(desktop)]
            update_install,
            audio_play,
            playback_report,
            import_report
        ])
        .run(tauri::generate_context!())
        .expect("error while running Frost");
}
