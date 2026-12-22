//! Sync between this device's library and the Frost account: playlists, liked songs and the look.
//!
//! Each run compares the library with what was last synced (`Meta`, kept in the library's state
//! table), pulls what other devices changed, merges it in (frost_account::sync), and pushes what
//! changed here. Changes made offline are simply differences found on the next run. Songs are matched
//! by `SongRef`; a song another device has but this one doesn't is kept in the synced playlist and
//! counted as missing here, never dropped. Music files are never sent.

use crate::account;
use crate::Lib;
use frost_account::client::{Client, Error};
use frost_account::sync::*;
use frost_account::username_key;
use frost_core::library::{LibTrack, Library};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

const META: &str = "sync.meta";
const SETTINGS: &str = "settings";
/// Settings that follow the account. Volume, output device, folders, audio processing and window
/// placement stay with each device.
pub const SYNCED_SETTINGS: &[&str] = &[
    "theme",
    "palette",
    "dynColors",
    "accentCustom",
    "accent2Custom",
    "tintK",
    "glowK",
    "satK",
    "glassK",
    "bgFx",
    "snow",
    "snowK",
    "animK",
    "motion",
    "animations",
    "compact",
    "navPos",
    "viz",
    "vizMode",
    "vizIntensity",
    "vizSensitivity",
    "vizSpeed",
    "vizColor",
    "vizBgA",
    "vizGlow",
    "vizBass",
    "vizMid",
    "vizTreble",
    "vizParticles",
    "vizScale",
    "vizAlign",
    "vizFull",
    "vinylSize",
    "vinylRpm",
    "vinylLight",
    "vinylBg",
    "camYaw",
    "camTilt",
    "camPersp",
    "vinylShadow",
    "camAuto",
    "shuffle",
    "repeat",
    "autoplay",
    "autoplayLists",
];
/// bytes per push request, below the server's body limit
const PUSH_BYTES: usize = 8 * 1024 * 1024;

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
struct PlBase {
    /// the local playlist; kept after a local delete until the delete is sent
    id: Option<i64>,
    rev: i64,
    /// what the server held at `rev`; None = deleted, or never sent
    data: Option<PlaylistData>,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
struct LikeBase {
    rev: i64,
    liked: bool,
    song: SongRef,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
struct SetBase {
    rev: i64,
    data: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Default, Debug)]
pub struct Meta {
    /// "<server>|<username>": the meta of another account is never used
    account: String,
    enabled: bool,
    rev: i64,
    pls: BTreeMap<String, PlBase>,
    likes: BTreeMap<String, LikeBase>,
    settings: Option<SetBase>,
    last_ok: i64,
    error: String,
    pending: usize,
    missing: usize,
}

impl Meta {
    pub fn load(lib: &Library, account: &str) -> Meta {
        let m: Option<Meta> = lib
            .state_get(META)
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok());
        match m {
            Some(m) if m.account == account => m,
            // an account this device hasn't synced with: on, until someone turns it off here
            _ => Meta {
                account: account.into(),
                enabled: true,
                ..Default::default()
            },
        }
    }
    pub fn save(&self, lib: &Library) {
        if let Ok(s) = serde_json::to_string(self) {
            let _ = lib.state_set(META, &s);
        }
    }
    /// The server knows less than this device: keep which playlist is which, forget the rest.
    fn forget_bases(&mut self) {
        self.rev = 0;
        for b in self.pls.values_mut() {
            b.rev = 0;
            b.data = None;
        }
        self.likes.clear();
        self.settings = None;
    }
}

#[derive(Serialize, Default, Clone, Debug, PartialEq)]
pub struct Applied {
    /// synced settings that changed here
    pub settings: Option<Map<String, Value>>,
    /// songs, likes or playlists changed here
    pub library: bool,
}

#[derive(Debug)]
pub enum Fail {
    Server(Error),
    Local(String),
}
impl From<Error> for Fail {
    fn from(e: Error) -> Fail {
        Fail::Server(e)
    }
}
fn local<E: std::fmt::Display>(e: E) -> Fail {
    Fail::Local(e.to_string())
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

fn new_uuid() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

// ------------------------------------------------------------------ the library as sync sees it

struct Local {
    tracks: Vec<LibTrack>,
    by_id: HashMap<i64, usize>,
    by_key: HashMap<String, Vec<usize>>,
}

fn key_of(t: &LibTrack) -> String {
    song_key(&t.kind, &t.path, &t.artist, &t.title)
}
fn ref_of(t: &LibTrack) -> SongRef {
    SongRef {
        k: key_of(t),
        t: t.title.clone(),
        a: t.artist.clone(),
        al: t.album.clone(),
        d: t.dur,
        art: if t.kind == "yt" && t.art.starts_with("https://") {
            t.art.clone()
        } else {
            String::new()
        },
    }
}
fn keys(d: &PlaylistData) -> Vec<String> {
    d.items.iter().map(|r| r.k.clone()).collect()
}

impl Local {
    fn load(lib: &Library) -> Result<Local, Fail> {
        let mut l = Local {
            tracks: vec![],
            by_id: HashMap::new(),
            by_key: HashMap::new(),
        };
        for t in lib.all().map_err(local)? {
            l.add(t);
        }
        Ok(l)
    }
    fn add(&mut self, t: LibTrack) -> usize {
        let i = self.tracks.len();
        self.by_id.insert(t.id, i);
        self.by_key.entry(key_of(&t)).or_default().push(i);
        self.tracks.push(t);
        i
    }
    /// Whether this device can play the song: it has it, or it's a stream it can add.
    fn here(&self, k: &str) -> bool {
        k.starts_with("yt:") || self.by_key.contains_key(k)
    }
    /// This device's copy of a song: the one whose length is closest; streams are added if missing.
    fn ensure(&mut self, lib: &Library, r: &SongRef) -> Result<Option<i64>, Fail> {
        if let Some(v) = self.by_key.get(&r.k) {
            let best = v
                .iter()
                .min_by_key(|&&i| (self.tracks[i].dur as i64 - r.d as i64).abs());
            return Ok(best.map(|&i| self.tracks[i].id));
        }
        let Some(vid) = r.k.strip_prefix("yt:") else {
            return Ok(None);
        };
        let t = match lib.by_path(vid).map_err(local)? {
            Some(t) => t,
            None => lib
                .upsert_remote(vid, &r.t, &r.a, r.d, &r.art)
                .map_err(local)?,
        };
        let id = t.id;
        self.add(t);
        Ok(Some(id))
    }
    fn liked(&self, k: &str) -> bool {
        self.by_key
            .get(k)
            .is_some_and(|v| v.iter().any(|&i| self.tracks[i].fav))
    }
    fn set_fav(&mut self, lib: &Library, id: i64, on: bool) -> Result<(), Fail> {
        lib.set_fav(id, on).map_err(local)?;
        if let Some(&i) = self.by_id.get(&id) {
            self.tracks[i].fav = on;
        }
        Ok(())
    }
}

struct LocalPl {
    name: String,
    ids: Vec<i64>,
    keys: Vec<String>,
}

fn playlists(lib: &Library, l: &Local) -> Result<HashMap<i64, LocalPl>, Fail> {
    Ok(lib
        .playlists()
        .map_err(local)?
        .into_iter()
        .map(|p| {
            let keys = p
                .tracks
                .iter()
                .filter_map(|id| l.by_id.get(id).map(|&i| key_of(&l.tracks[i])))
                .collect();
            (
                p.id,
                LocalPl {
                    name: p.name,
                    ids: p.tracks,
                    keys,
                },
            )
        })
        .collect())
}

/// SongRefs for a list of keys, taking each song's details from wherever they are known.
fn refs(keys: &[String], known: &[&[SongRef]], l: &Local) -> Vec<SongRef> {
    let mut m: HashMap<&str, SongRef> = HashMap::new();
    for list in known {
        for r in *list {
            m.entry(&r.k).or_insert_with(|| r.clone());
        }
    }
    keys.iter()
        .map(|k| {
            m.get(k.as_str()).cloned().unwrap_or_else(|| {
                l.by_key
                    .get(k)
                    .and_then(|v| v.first())
                    .map(|&i| ref_of(&l.tracks[i]))
                    .unwrap_or_else(|| SongRef {
                        k: k.clone(),
                        ..Default::default()
                    })
            })
        })
        .collect()
}

fn read_settings(lib: &Library) -> Map<String, Value> {
    lib.state_get(SETTINGS)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}
fn pick(m: &Map<String, Value>) -> Map<String, Value> {
    m.iter()
        .filter(|(k, _)| SYNCED_SETTINGS.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

// ------------------------------------------------------------------ one run

struct Run<'a> {
    lib: &'a Library,
    meta: &'a mut Meta,
    l: Local,
    applied: Applied,
}

impl Run<'_> {
    fn reconcile(&mut self, r: &Record) -> Result<(), Fail> {
        match r.kind.as_str() {
            KIND_PLAYLIST => self.playlist_in(&r.key, r.rev, r.data.clone()),
            KIND_LIKE => self.like_in(&r.key, r.rev, r.data.clone()),
            KIND_SETTINGS => self.settings_in(r.rev, r.data.clone()),
            _ => Ok(()),
        }
    }

    fn playlist_in(&mut self, uuid: &str, rev: i64, data: Option<Value>) -> Result<(), Fail> {
        let base = self.meta.pls.get(uuid).cloned();
        if base.as_ref().is_some_and(|b| rev <= b.rev && b.rev > 0) {
            return Ok(());
        }
        let remote: Option<PlaylistData> = data.and_then(|d| serde_json::from_value(d).ok());
        let pls = playlists(self.lib, &self.l)?;
        let mut lid = base
            .as_ref()
            .and_then(|b| b.id)
            .filter(|id| pls.contains_key(id));
        if lid.is_none() && base.is_none() {
            // the first sync of a device: a playlist of the same name here is the same playlist
            if let Some(d) = &remote {
                let mapped: HashSet<i64> = self.meta.pls.values().filter_map(|b| b.id).collect();
                lid = pls
                    .iter()
                    .filter(|(id, p)| {
                        !mapped.contains(id) && p.name.to_lowercase() == d.name.to_lowercase()
                    })
                    .map(|(id, _)| *id)
                    .min();
            }
        }
        let base_data = base.as_ref().and_then(|b| b.data.clone());
        let entry = match (remote, lid) {
            (None, None) => PlBase {
                id: None,
                rev,
                data: None,
            },
            (None, Some(id)) => {
                let p = &pls[&id];
                let unchanged = base_data.as_ref().is_some_and(|bd| {
                    let visible: Vec<String> =
                        keys(bd).into_iter().filter(|k| self.l.here(k)).collect();
                    bd.name == p.name && visible == p.keys
                });
                if unchanged {
                    self.lib.playlist_delete(id).map_err(local)?;
                    self.applied.library = true;
                    PlBase {
                        id: None,
                        rev,
                        data: None,
                    }
                } else {
                    // edited here after it was deleted elsewhere: it's sent again
                    PlBase {
                        id: Some(id),
                        rev,
                        data: None,
                    }
                }
            }
            (Some(d), None) => {
                let gone_here = base.as_ref().and_then(|b| b.id).is_some();
                if gone_here && base_data.as_ref() == Some(&d) {
                    // deleted here, untouched elsewhere: the delete is sent
                    PlBase {
                        id: base.and_then(|b| b.id),
                        rev,
                        data: Some(d),
                    }
                } else {
                    let mut ids = vec![];
                    for r in &d.items {
                        if let Some(id) = self.l.ensure(self.lib, r)? {
                            ids.push(id);
                        }
                    }
                    let id = self.lib.playlist_create(&d.name, &ids).map_err(local)?;
                    self.applied.library = true;
                    PlBase {
                        id: Some(id),
                        rev,
                        data: Some(d),
                    }
                }
            }
            (Some(d), Some(id)) => {
                let p = &pls[&id];
                let bkeys = base_data.as_ref().map(keys).unwrap_or_default();
                let l = &self.l;
                let merged = merge_items(&bkeys, &p.keys, &keys(&d), &|k| l.here(k));
                let name = match &base_data {
                    Some(bd) if bd.name != p.name => p.name.clone(),
                    _ => d.name.clone(),
                };
                let known = refs(
                    &merged,
                    &[&d.items, base_data.as_ref().map_or(&[][..], |b| &b.items)],
                    &self.l,
                );
                let mut ids = vec![];
                for r in &known {
                    if let Some(id) = self.l.ensure(self.lib, r)? {
                        ids.push(id);
                    }
                }
                if ids != p.ids {
                    self.lib.playlist_set(id, &ids).map_err(local)?;
                    self.applied.library = true;
                }
                if name != p.name {
                    self.lib.playlist_rename(id, &name).map_err(local)?;
                    self.applied.library = true;
                }
                PlBase {
                    id: Some(id),
                    rev,
                    data: Some(d),
                }
            }
        };
        self.meta.pls.insert(uuid.to_string(), entry);
        Ok(())
    }

    fn like_in(&mut self, key: &str, rev: i64, data: Option<Value>) -> Result<(), Fail> {
        let base = self.meta.likes.get(key).cloned();
        if base.as_ref().is_some_and(|b| rev <= b.rev && b.rev > 0) {
            return Ok(());
        }
        let remote: Option<LikeData> = data.and_then(|d| serde_json::from_value(d).ok());
        let remote_liked = remote.as_ref().is_some_and(|r| r.liked);
        let song = remote
            .map(|r| r.song)
            .or_else(|| base.as_ref().map(|b| b.song.clone()))
            .unwrap_or_else(|| SongRef {
                k: key.into(),
                ..Default::default()
            });
        let local_liked = self.l.liked(key);
        // a like or unlike made here since the last sync is kept (it's sent next)
        let changed_here = local_liked != base.as_ref().is_some_and(|b| b.liked);
        if !changed_here && local_liked != remote_liked {
            if remote_liked {
                if let Some(id) = self.l.ensure(self.lib, &song)? {
                    self.l.set_fav(self.lib, id, true)?;
                    self.applied.library = true;
                }
            } else {
                let ids: Vec<i64> = self
                    .l
                    .by_key
                    .get(key)
                    .into_iter()
                    .flatten()
                    .map(|&i| self.l.tracks[i].id)
                    .collect();
                for id in ids {
                    self.l.set_fav(self.lib, id, false)?;
                }
                self.applied.library = true;
            }
        }
        self.meta.likes.insert(
            key.into(),
            LikeBase {
                rev,
                liked: remote_liked,
                song,
            },
        );
        Ok(())
    }

    fn settings_in(&mut self, rev: i64, data: Option<Value>) -> Result<(), Fail> {
        if self
            .meta
            .settings
            .as_ref()
            .is_some_and(|b| rev <= b.rev && b.rev > 0)
        {
            return Ok(());
        }
        let theirs = pick(
            data.as_ref()
                .and_then(|d| d.as_object())
                .unwrap_or(&Map::new()),
        );
        let mut full = read_settings(self.lib);
        let ours = pick(&full);
        let merged = match &self.meta.settings {
            // a device's first sync takes the account's look
            None => {
                let mut m = ours.clone();
                m.extend(theirs.clone());
                m
            }
            Some(b) => merge_settings(&b.data, &ours, &theirs),
        };
        if merged != ours {
            full.extend(merged.clone());
            self.lib
                .state_set(SETTINGS, &Value::Object(full).to_string())
                .map_err(local)?;
            self.applied.settings = Some(merged);
        }
        self.meta.settings = Some(SetBase { rev, data: theirs });
        Ok(())
    }

    /// What changed here since the last sync. `claim` gives this device's new playlists their sync
    /// ids; without it nothing is recorded (for counting only).
    fn changes(&mut self, claim: bool) -> Result<Vec<Change>, Fail> {
        let mut out = vec![];
        let pls = playlists(self.lib, &self.l)?;
        let l = &self.l;
        for (uuid, b) in &self.meta.pls {
            match b.id {
                Some(id) if pls.contains_key(&id) => {
                    let p = &pls[&id];
                    let bkeys = b.data.as_ref().map(keys).unwrap_or_default();
                    let full = merge_items(&bkeys, &p.keys, &bkeys, &|k| l.here(k));
                    let same = b
                        .data
                        .as_ref()
                        .is_some_and(|bd| bd.name == p.name && full == bkeys);
                    if !same {
                        let items =
                            refs(&full, &[b.data.as_ref().map_or(&[][..], |d| &d.items)], l);
                        out.push(Change {
                            kind: KIND_PLAYLIST.into(),
                            key: uuid.clone(),
                            base_rev: b.rev,
                            data: Some(
                                serde_json::to_value(PlaylistData {
                                    name: p.name.clone(),
                                    items,
                                })
                                .map_err(local)?,
                            ),
                        });
                    }
                }
                Some(_) if b.data.is_some() => out.push(Change {
                    kind: KIND_PLAYLIST.into(),
                    key: uuid.clone(),
                    base_rev: b.rev,
                    data: None,
                }),
                _ => {}
            }
        }
        let mapped: HashSet<i64> = self.meta.pls.values().filter_map(|b| b.id).collect();
        let mut fresh: Vec<(&i64, &LocalPl)> =
            pls.iter().filter(|(id, _)| !mapped.contains(id)).collect();
        fresh.sort_by_key(|(id, _)| **id);
        for (id, p) in fresh {
            let uuid = new_uuid();
            let items = refs(&p.keys, &[], l);
            out.push(Change {
                kind: KIND_PLAYLIST.into(),
                key: uuid.clone(),
                base_rev: 0,
                data: Some(
                    serde_json::to_value(PlaylistData {
                        name: p.name.clone(),
                        items,
                    })
                    .map_err(local)?,
                ),
            });
            if claim {
                self.meta.pls.insert(
                    uuid,
                    PlBase {
                        id: Some(*id),
                        rev: 0,
                        data: None,
                    },
                );
            }
        }

        let mut liked: BTreeMap<String, SongRef> = BTreeMap::new();
        for t in self.l.tracks.iter().filter(|t| t.fav) {
            liked.entry(key_of(t)).or_insert_with(|| ref_of(t));
        }
        for (k, song) in &liked {
            let b = self.meta.likes.get(k);
            if !b.is_some_and(|b| b.liked) {
                out.push(Change {
                    kind: KIND_LIKE.into(),
                    key: k.clone(),
                    base_rev: b.map_or(0, |b| b.rev),
                    data: Some(
                        serde_json::to_value(LikeData {
                            liked: true,
                            song: song.clone(),
                        })
                        .map_err(local)?,
                    ),
                });
            }
        }
        for (k, b) in &self.meta.likes {
            // only songs this device has can have been unliked here
            if b.liked && !liked.contains_key(k) && self.l.by_key.contains_key(k) {
                out.push(Change {
                    kind: KIND_LIKE.into(),
                    key: k.clone(),
                    base_rev: b.rev,
                    data: Some(
                        serde_json::to_value(LikeData {
                            liked: false,
                            song: b.song.clone(),
                        })
                        .map_err(local)?,
                    ),
                });
            }
        }

        let ours = pick(&read_settings(self.lib));
        let b = self.meta.settings.as_ref();
        if !ours.is_empty() && !b.is_some_and(|b| b.data == ours) {
            out.push(Change {
                kind: KIND_SETTINGS.into(),
                key: "settings".into(),
                base_rev: b.map_or(0, |b| b.rev),
                data: Some(Value::Object(ours)),
            });
        }
        Ok(out)
    }

    /// The server took a change: it is now what was last synced.
    fn commit(&mut self, c: &Change, rev: i64) {
        match c.kind.as_str() {
            KIND_PLAYLIST => {
                let data: Option<PlaylistData> =
                    c.data.clone().and_then(|d| serde_json::from_value(d).ok());
                let id = if data.is_some() {
                    self.meta.pls.get(&c.key).and_then(|b| b.id)
                } else {
                    None
                };
                self.meta
                    .pls
                    .insert(c.key.clone(), PlBase { id, rev, data });
            }
            KIND_LIKE => {
                if let Some(d) = c
                    .data
                    .clone()
                    .and_then(|d| serde_json::from_value::<LikeData>(d).ok())
                {
                    self.meta.likes.insert(
                        c.key.clone(),
                        LikeBase {
                            rev,
                            liked: d.liked,
                            song: d.song,
                        },
                    );
                }
            }
            KIND_SETTINGS => {
                let data = c
                    .data
                    .as_ref()
                    .and_then(|d| d.as_object())
                    .cloned()
                    .unwrap_or_default();
                self.meta.settings = Some(SetBase { rev, data });
            }
            _ => {}
        }
    }

    /// Songs in synced playlists that aren't on this device.
    fn missing(&self) -> usize {
        self.meta
            .pls
            .values()
            .filter(|b| b.id.is_some())
            .filter_map(|b| b.data.as_ref())
            .flat_map(|d| d.items.iter())
            .filter(|r| !self.l.here(&r.k))
            .count()
    }
}

/// One sync: pull, merge, push. `meta` is updated as far as the run got, also when it fails.
pub async fn run(lib: &Library, c: &Client, token: &str, meta: &mut Meta) -> Result<Applied, Fail> {
    let l = Local::load(lib)?;
    let mut r = Run {
        lib,
        meta,
        l,
        applied: Applied::default(),
    };
    // counted before any network call, so an offline run still says what is waiting
    r.meta.pending = r.changes(false)?.len();
    loop {
        let p = c.pull(token, r.meta.rev).await?;
        if p.reset {
            r.meta.forget_bases();
        }
        for rec in &p.records {
            r.reconcile(rec)?;
        }
        r.meta.rev = p.rev;
        if !p.more {
            break;
        }
    }
    for _ in 0..4 {
        let changes = r.changes(true)?;
        r.meta.pending = changes.len();
        if changes.is_empty() {
            break;
        }
        let mut batch: Vec<Change> = vec![];
        let mut size = 0;
        let mut batches = vec![];
        for ch in changes {
            let n = ch.data.as_ref().map_or(0, |d| d.to_string().len()) + 200;
            if !batch.is_empty() && (batch.len() >= PUSH_MAX || size + n > PUSH_BYTES) {
                batches.push(std::mem::take(&mut batch));
                size = 0;
            }
            size += n;
            batch.push(ch);
        }
        batches.push(batch);
        for b in batches {
            let res = c.push(token, b.clone()).await?;
            for (ch, o) in b.iter().zip(res) {
                match o {
                    Outcome::Ok { rev } => r.commit(ch, rev),
                    Outcome::Conflict { current } => r.reconcile(&current)?,
                }
            }
        }
    }
    r.meta.pending = r.changes(false)?.len();
    r.meta.missing = r.missing();
    Ok(r.applied)
}

// ------------------------------------------------------------------ the app side

#[derive(Serialize, Clone, Default, Debug)]
pub struct Status {
    enabled: bool,
    signed_in: bool,
    /// off, idle, syncing, offline, error, signed_out
    state: String,
    last_ok: i64,
    error: String,
    pending: usize,
    missing: usize,
}

#[derive(Default)]
pub struct SyncState {
    run: tokio::sync::Mutex<()>,
    state: std::sync::Mutex<String>,
    wake: tokio::sync::Notify,
}
impl SyncState {
    /// Someone signed in: sync now instead of at the next two-minute turn.
    pub fn signed_in(&self) {
        self.wake.notify_one();
    }
}

fn status_of(lib: &Lib, st: &SyncState) -> Status {
    let state = st.state.lock().map(|s| s.clone()).unwrap_or_default();
    match account::signed_in(lib) {
        Ok((c, _, s)) => {
            let m = Meta::load(lib, &format!("{}|{}", c.base(), username_key(&s.username)));
            Status {
                enabled: m.enabled,
                signed_in: true,
                state: if !m.enabled {
                    "off".into()
                } else if state.is_empty() {
                    "idle".into()
                } else {
                    state
                },
                last_ok: m.last_ok,
                error: m.error,
                pending: m.pending,
                missing: m.missing,
            }
        }
        Err(_) => Status {
            state: "signed_out".into(),
            ..Default::default()
        },
    }
}

fn set_state(app: &AppHandle, s: &str) {
    if let Some(st) = app.try_state::<Arc<SyncState>>() {
        if let Ok(mut g) = st.state.lock() {
            *g = s.into();
        }
        let lib = app.state::<Lib>();
        let _ = app.emit("sync-status", status_of(&lib, &st));
    }
}

/// One run if sync is on and someone is signed in. Runs never overlap.
pub async fn run_once(app: &AppHandle) {
    let st = app.state::<Arc<SyncState>>().inner().clone();
    let _g = st.run.lock().await;
    let lib = app.state::<Lib>().inner().clone();
    let Ok((c, base, stored)) = account::signed_in(&lib) else {
        return set_state(app, "signed_out");
    };
    let mut meta = Meta::load(
        &lib,
        &format!("{}|{}", c.base(), username_key(&stored.username)),
    );
    if !meta.enabled {
        return set_state(app, "off");
    }
    set_state(app, "syncing");
    let state = match run(&lib, &c, &stored.token, &mut meta).await {
        Ok(applied) => {
            meta.last_ok = now();
            meta.error.clear();
            if applied != Applied::default() {
                let _ = app.emit("sync-applied", applied);
            }
            "idle"
        }
        Err(Fail::Server(e)) if e.code() == "offline" => {
            meta.error = e.to_string();
            "offline"
        }
        Err(Fail::Server(e)) if e.ends_session() => {
            meta.error = account::fail(&lib, &base, e);
            "signed_out"
        }
        Err(Fail::Server(e)) => {
            meta.error = e.to_string();
            "error"
        }
        Err(Fail::Local(e)) => {
            meta.error = format!("This device's library couldn't be updated: {e}");
            "error"
        }
    };
    meta.save(&lib);
    set_state(app, state);
}

/// Runs a sync every two minutes, and whenever woken.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(8)).await;
        let st = app.state::<Arc<SyncState>>().inner().clone();
        loop {
            run_once(&app).await;
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(120)) => {}
                _ = st.wake.notified() => {}
            }
        }
    });
}

#[tauri::command]
pub fn sync_status(lib: State<'_, Lib>, st: State<'_, Arc<SyncState>>) -> Status {
    status_of(&lib, &st)
}

#[tauri::command]
pub async fn sync_set_enabled(app: AppHandle, on: bool) -> Result<Status, String> {
    let lib = app.state::<Lib>().inner().clone();
    let (c, _, s) = account::signed_in(&lib)?;
    let st = app.state::<Arc<SyncState>>().inner().clone();
    {
        let _g = st.run.lock().await;
        let mut m = Meta::load(&lib, &format!("{}|{}", c.base(), username_key(&s.username)));
        m.enabled = on;
        m.save(&lib);
    }
    if on {
        run_once(&app).await;
    } else {
        set_state(&app, "off");
    }
    Ok(status_of(&lib, &st))
}

/// Syncs now and returns how it went.
#[tauri::command]
pub async fn sync_now(app: AppHandle) -> Status {
    run_once(&app).await;
    let lib = app.state::<Lib>();
    let st = app.state::<Arc<SyncState>>();
    status_of(&lib, &st)
}

#[cfg(test)]
mod tests {
    use super::*;
    use frost_account::server::{serve, App, Config};
    use std::path::{Path, PathBuf};

    struct Dev {
        lib: Library,
        meta: Meta,
        _dir: Tmp,
    }
    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("frost-sync-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    /// one second of silence, 8 kHz mono 16-bit PCM
    fn wav(p: &Path) {
        let data = 16_000u32;
        let mut w = b"RIFF".to_vec();
        w.extend((36 + data).to_le_bytes());
        w.extend(b"WAVEfmt ");
        w.extend(16u32.to_le_bytes());
        w.extend(1u16.to_le_bytes());
        w.extend(1u16.to_le_bytes());
        w.extend(8000u32.to_le_bytes());
        w.extend(16000u32.to_le_bytes());
        w.extend(2u16.to_le_bytes());
        w.extend(16u16.to_le_bytes());
        w.extend(b"data");
        w.extend(data.to_le_bytes());
        w.extend(vec![0u8; data as usize]);
        std::fs::write(p, w).unwrap();
    }
    fn dev(name: &str, songs: &[&str]) -> Dev {
        let dir = tmp(name);
        let lib = Library::memory(dir.join("art")).unwrap();
        for s in songs {
            let p = dir.join(format!("{s}.wav"));
            wav(&p);
            lib.import_file(&p, None, "local", false).unwrap();
        }
        Dev {
            lib,
            meta: Meta {
                account: "t".into(),
                enabled: true,
                ..Default::default()
            },
            _dir: Tmp(dir),
        }
    }
    fn id(d: &Dev, title: &str) -> i64 {
        d.lib
            .all()
            .unwrap()
            .into_iter()
            .find(|t| t.title == title)
            .unwrap_or_else(|| panic!("{title}"))
            .id
    }
    fn titles(d: &Dev, name: &str) -> Vec<String> {
        let p = d
            .lib
            .playlists()
            .unwrap()
            .into_iter()
            .find(|p| p.name == name)
            .unwrap_or_else(|| panic!("no playlist {name}"));
        p.tracks
            .iter()
            .map(|t| d.lib.get(*t).unwrap().unwrap().title)
            .collect()
    }
    fn names(d: &Dev) -> Vec<String> {
        d.lib
            .playlists()
            .unwrap()
            .into_iter()
            .map(|p| p.name)
            .collect()
    }
    fn settings(d: &Dev) -> Value {
        serde_json::from_str(&d.lib.state_get(SETTINGS).unwrap().unwrap()).unwrap()
    }
    fn set_settings(d: &Dev, v: Value) {
        d.lib.state_set(SETTINGS, &v.to_string()).unwrap();
    }
    async fn sync(d: &mut Dev, c: &Client, tok: &str) -> Applied {
        run(&d.lib, c, tok, &mut d.meta).await.unwrap()
    }

    #[test]
    fn signing_in_syncs_unless_it_was_turned_off_here() {
        let d = dev("choice", &[]);
        assert!(Meta::load(&d.lib, "srv|joe").enabled);
        let mut m = Meta::load(&d.lib, "srv|joe");
        m.enabled = false;
        m.save(&d.lib);
        assert!(!Meta::load(&d.lib, "srv|joe").enabled, "the choice is kept");
        assert!(
            Meta::load(&d.lib, "srv|ann").enabled,
            "another account's own"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn two_devices_stay_in_step() {
        let sdir = tmp("server");
        let _s = Tmp(sdir.clone());
        let app = App::open(Config::new(sdir.join("a.db"))).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(serve(app, listener, std::future::pending()));
        let c = Client::new(&base).unwrap();
        let ta = c
            .register("two-devices", "correct horse battery", "A")
            .await
            .unwrap()
            .token;
        let tb = c
            .login("two-devices", "correct horse battery", "B")
            .await
            .unwrap()
            .token;

        // A has One and Two, B has One (its own copy) and Three
        let mut a = dev("a", &["Ann - One", "Ann - Two"]);
        let mut b = dev("b", &["Ann - One", "Bob - Three"]);
        let x = a
            .lib
            .upsert_remote(
                "vidX",
                "Ex",
                "Yt Artist",
                200,
                "https://i.ytimg.com/vi/vidX/hq.jpg",
            )
            .unwrap()
            .id;
        a.lib
            .playlist_create("Mix", &[id(&a, "One"), id(&a, "Two"), x])
            .unwrap();
        a.lib.set_fav(id(&a, "One"), true).unwrap();
        set_settings(
            &a,
            serde_json::json!({"theme": "light", "vizMode": "tunnel", "volume": 0.3}),
        );
        b.lib.playlist_create("mix", &[id(&b, "Three")]).unwrap();
        set_settings(&b, serde_json::json!({"theme": "dark", "volume": 0.9}));

        // --- first sync of each: B's "mix" is A's "Mix"; nothing is lost on either side
        sync(&mut a, &c, &ta).await;
        let got = sync(&mut b, &c, &tb).await;
        assert!(got.library);
        assert_eq!(got.settings.unwrap()["theme"], "light");
        assert_eq!(names(&b), vec!["Mix"]);
        assert_eq!(
            titles(&b, "Mix"),
            vec!["Three", "One", "Ex"],
            "Two isn't on B"
        );
        assert_eq!(b.meta.missing, 1);
        assert!(
            b.lib.get(id(&b, "One")).unwrap().unwrap().fav,
            "the like followed"
        );
        assert_eq!(settings(&b)["theme"], "light");
        assert_eq!(settings(&b)["vizMode"], "tunnel");
        assert_eq!(settings(&b)["volume"], 0.9, "volume stays per device");
        sync(&mut a, &c, &ta).await;
        assert_eq!(
            titles(&a, "Mix"),
            vec!["One", "Two", "Ex"],
            "Three isn't on A"
        );
        assert_eq!(a.meta.missing, 1);
        assert_eq!((a.meta.pending, b.meta.pending), (0, 0));

        // --- both edit offline: A removes Two and renames; B adds a stream
        let mix_a = a.lib.playlists().unwrap()[0].id;
        a.lib.playlist_set(mix_a, &[id(&a, "One"), x]).unwrap();
        a.lib.playlist_rename(mix_a, "Mix 2").unwrap();
        let y = b
            .lib
            .upsert_remote("vidY", "Why", "Yt Artist", 180, "")
            .unwrap()
            .id;
        let mix_b = b.lib.playlists().unwrap()[0].id;
        let mut ids: Vec<i64> = b.lib.playlists().unwrap()[0].tracks.clone();
        ids.push(y);
        b.lib.playlist_set(mix_b, &ids).unwrap();
        sync(&mut a, &c, &ta).await;
        sync(&mut b, &c, &tb).await;
        sync(&mut a, &c, &ta).await;
        assert_eq!(names(&a), vec!["Mix 2"]);
        assert_eq!(names(&b), vec!["Mix 2"]);
        assert_eq!(titles(&a, "Mix 2"), vec!["One", "Ex", "Why"]);
        assert_eq!(titles(&b, "Mix 2"), vec!["Three", "One", "Ex", "Why"]);

        // --- likes: B unlikes One and likes Three (which A doesn't have)
        b.lib.set_fav(id(&b, "One"), false).unwrap();
        b.lib.set_fav(id(&b, "Three"), true).unwrap();
        sync(&mut b, &c, &tb).await;
        sync(&mut a, &c, &ta).await;
        assert!(!a.lib.get(id(&a, "One")).unwrap().unwrap().fav);
        sync(&mut a, &c, &ta).await;
        let all = c.pull(&ta, 0).await.unwrap().records;
        let three = all.iter().find(|r| r.key == "song:bob|three").unwrap();
        assert_eq!(
            three.data.as_ref().unwrap()["liked"],
            true,
            "A didn't undo a like of a song it doesn't have"
        );

        // --- settings changed on both: each keeps the other's change
        let mut sa = settings(&a);
        sa["glowK"] = serde_json::json!(2);
        set_settings(&a, sa);
        let mut sb = settings(&b);
        sb["theme"] = serde_json::json!("dark");
        set_settings(&b, sb);
        sync(&mut a, &c, &ta).await;
        sync(&mut b, &c, &tb).await;
        sync(&mut a, &c, &ta).await;
        for (d, vol) in [(&a, 0.3), (&b, 0.9)] {
            let s = settings(d);
            assert_eq!(
                (
                    s["theme"].as_str(),
                    s["glowK"].as_i64(),
                    s["vizMode"].as_str()
                ),
                (Some("dark"), Some(2), Some("tunnel"))
            );
            assert_eq!(s["volume"], vol);
        }

        // --- a delete reaches the other device when it hadn't changed the playlist there
        a.lib.playlist_delete(mix_a).unwrap();
        sync(&mut a, &c, &ta).await;
        sync(&mut b, &c, &tb).await;
        assert!(names(&b).is_empty());

        // --- an edit beats a delete made elsewhere at the same time
        b.lib.playlist_create("Keep", &[id(&b, "Three")]).unwrap();
        sync(&mut b, &c, &tb).await;
        sync(&mut a, &c, &ta).await;
        assert_eq!(names(&a), vec!["Keep"]);
        assert!(titles(&a, "Keep").is_empty(), "Three isn't on A");
        let keep_a = a.lib.playlists().unwrap()[0].id;
        a.lib.playlist_delete(keep_a).unwrap();
        let keep_b = b.lib.playlists().unwrap()[0].id;
        b.lib
            .playlist_set(keep_b, &[id(&b, "Three"), id(&b, "One")])
            .unwrap();
        sync(&mut a, &c, &ta).await;
        sync(&mut b, &c, &tb).await;
        sync(&mut a, &c, &ta).await;
        assert_eq!(names(&b), vec!["Keep"]);
        assert_eq!(titles(&b, "Keep"), vec!["Three", "One"]);
        assert_eq!(names(&a), vec!["Keep"]);
        assert_eq!(titles(&a, "Keep"), vec!["One"]);

        // --- offline: the run fails cleanly, the change is sent on the next run
        let keep_a = a.lib.playlists().unwrap()[0].id;
        a.lib.playlist_rename(keep_a, "Kept offline").unwrap();
        let dead = Client::new("http://127.0.0.1:9").unwrap();
        match run(&a.lib, &dead, &ta, &mut a.meta).await {
            Err(Fail::Server(e)) => assert_eq!(e.code(), "offline"),
            other => panic!("{other:?}"),
        }
        assert_eq!(
            a.meta.pending, 1,
            "the waiting rename is counted while offline"
        );
        sync(&mut a, &c, &ta).await;
        sync(&mut b, &c, &tb).await;
        assert_eq!(names(&b), vec!["Kept offline"]);

        // --- nothing left to send, and running again changes nothing
        assert_eq!(sync(&mut a, &c, &ta).await, Applied::default());
        assert_eq!(sync(&mut b, &c, &tb).await, Applied::default());
        assert_eq!((a.meta.pending, b.meta.pending), (0, 0));
    }
}
