# Frost: accounts, macOS and phones — architecture report

Written 2026-12-14 against commit `e72b7d3` (2.11.0). Everything below marked *verified* was checked in this
repository or on the build machine; everything marked *assumption* still has to be confirmed.

## 0. What Frost is today

| Layer | What it is | Platform ties |
|---|---|---|
| `frost-core` (Rust) | library (SQLite via `rusqlite`, bundled), playlists, import/matching, lyrics, search, offline cache, a local HTTP audio server (`stream.rs`, `tiny_http`) | cross-platform Rust; `audio.rs` downloads and runs **yt-dlp** as a separate program |
| `src-tauri` (Rust) | Tauri 2 shell: ~100 commands, updater, dialogs, mini player | `mini.rs` uses Win32 window styles (`cfg(windows)`); bundle target is MSI only |
| `dist/` (JS/CSS) | the whole interface: playback through a WebView `<audio>` element and a Web Audio graph (EQ/DSP, visualizer analyser), lyrics sync, visualizers, importer | desktop layout; keyboard and mouse first |

Playback path (*verified*): the WebView plays `http://127.0.0.1:<port>/a/<id>` served by `frost-core`'s audio
server, which serves local files or streams resolved by yt-dlp. Web Audio (`createMediaElementSource`) runs
the DSP and the analyser.

## 1. What can be reused

- **All of `frost-core` on macOS** (Rust, SQLite, lofty, walkdir, reqwest with rustls). `audio.rs` already selects the
  `yt-dlp_macos` asset. *Assumption*: the macOS yt-dlp binary runs from the app's data folder once marked executable
  and not quarantined; must be tested on a Mac.
- **The interface on macOS** almost unchanged: WKWebView supports `<audio>`, Web Audio and canvas. Platform work:
  menu bar and ⌘ shortcuts, traffic-light window chrome instead of Frost's own title bar buttons, the mini player
  (Win32 styles → an `NSPanel`-like always-on-top window via Tauri options).
- **On phones**: the library, playlist, import parsing and matching, lyrics, account and sync logic (Rust compiles
  for Android/iOS through Tauri 2 mobile). The visual identity (CSS variables, palettes, visualizers) carries over.

## 2. What must be redesigned for phones

- **Layout**: a separate mobile shell (bottom tab bar: Home, Search, Library, Account; a full-screen Now Playing
  sheet; swipe-down to dismiss; 44–48 px touch targets). The desktop sidebar, hover states, right-click menus,
  drag-reorder and keyboard shortcuts do not translate.
- **Playback**: a WebView `<audio>` element is **not** a reliable phone player. iOS suspends the WebView in the
  background and offers no lock-screen controls from it; Android may kill a backgrounded WebView. Phones need a
  native player: **AVPlayer + MPNowPlayingInfoCenter / MPRemoteCommandCenter + AVAudioSession** on iOS and
  **Media3 ExoPlayer + MediaSession + a foreground MediaSessionService** on Android, written as a Tauri mobile
  plugin. The JS interface then drives the native player instead of `<audio>`.
- **Consequences of a native player**: the Web Audio graph does not see native audio, so the **DSP/EQ and the
  live visualizers cannot use the same pipeline**. Options: platform equalizers (Android `Equalizer`/`DynamicsProcessing`,
  iOS `AVAudioUnitEQ` via AVAudioEngine) and a visualizer fed by native FFT data (Android `Visualizer` needs the
  RECORD_AUDIO permission; iOS needs an AVAudioEngine tap). Both are real work, not a port.
- **Update:** phones now search and resolve YouTube on the device with the `rustypipe` crate (feature
  `native-youtube` in frost-core, turned on for Android and iOS by src-tauri), the same thing yt-dlp does on
  a computer, so nothing runs on a server. Not yet tried on a real phone. The note below is the original reason.
- **The streaming catalogue (YouTube via yt-dlp) does not work on phones as built.** iOS forbids launching
  bundled executables. On Android the desktop yt-dlp builds (PyInstaller, glibc) do not run on Android's libc;
  it would need an Android-built Python runtime. Running yt-dlp on a Frost server for phones would make Frost an
  extraction service for YouTube, which this project should not do. **Phones can play local and synced music
  files; streaming search/playback, autoplay radio and downloads from the catalogue are desktop-only** unless a
  licensed source is added. This is the biggest product limitation and is stated, not hidden.
- **Storage**: Android Storage Access Framework (persisted URI permissions) and iOS document picker /
  security-scoped bookmarks instead of folder paths.

## 3. Backend infrastructure

A small Frost-operated account service (this repository: `frost-account`). A version for Cloudflare is ready (section 8);
this is the standalone one:

- **Rust + axum + SQLite** (one server, WAL mode). SQLite's `UNIQUE` constraint on the normalised username makes
  registration races impossible to win twice; it handles thousands of users on a single small server. The schema
  is migrated with `PRAGMA user_version`; moving to Postgres later is a contained change.
- **TLS** terminated by a reverse proxy (Caddy with Let's Encrypt). The service listens on 127.0.0.1 only.
- **No secrets in clients**: clients hold only their own session token. There is no admin API and no shared key.
- **Sync (phase 2)**: per-user records (playlists, likes, settings, history) stored as versioned rows with
  hybrid logical clocks; the server never stores audio.
- **Backups**: nightly SQLite `.backup` copy off the server (operator task).

## 4. Platform audio changes

| | Windows | macOS | Android | iOS |
|---|---|---|---|---|
| Engine | WebView2 `<audio>` + Web Audio (today) | WKWebView `<audio>` + Web Audio (same code) | native ExoPlayer plugin | native AVPlayer plugin |
| Background play | yes | yes | foreground service | `audio` background mode |
| Lock screen / media keys | SMTC via WebView2 Media Session (*assumption*: test) | Now Playing via WebKit Media Session (*assumption*) | MediaSession notification | MPNowPlayingInfoCenter |
| DSP / EQ | Web Audio | Web Audio | platform EQ (new) | AVAudioEngine EQ (new) |
| Visualizer | analyser node | analyser node | native FFT (new, permission) | engine tap (new) |
| Streaming catalogue | yt-dlp | yt-dlp (macOS build) | **no** | **no** |

## 5. External accounts, certificates and costs (2026 list prices; confirm before buying)

| Item | Needed for | Cost |
|---|---|---|
| Server | accounts and sync | free (owner's computer today; Cloudflare free plan prepared, section 8) |
| Domain name | not needed: the server uses a `workers.dev` address | – |
| TLS certificate | HTTPS | free (Let's Encrypt via Caddy) |
| Apple Developer Program | macOS signing + notarization (Developer ID), iOS TestFlight/App Store | $99 / year |
| A Mac (or a hosted macOS CI runner) | every macOS and iOS build | hardware, or CI minutes |
| Google Play Console | Android distribution on Play | $25 once (sideloaded APKs need nothing) |
| Windows code-signing certificate (optional) | removes SmartScreen warnings | ≈ $100–300 / year |

macOS distribution outside the App Store needs a **Developer ID Application** certificate, **notarization**
(`notarytool` with an app-specific password or API key) and a **hardened runtime**; the bundled yt-dlp binary
must be signed too or launched from the data folder as today. An unsigned `.app`/`.dmg` is only for testing:
Gatekeeper blocks it for normal users. The Tauri updater works on macOS with the same signing key mechanism
(`.app.tar.gz` + `.sig`). iOS cannot self-update (App Store/TestFlight only); Android updates through Play or by
installing a newer signed APK.

## 6. Recommended order

1. **Accounts (this phase)**: service, client, desktop screens; tested locally with disposable accounts.
   Hosting choice needed before anyone else can use it.
2. **Sync**: playlists and likes first (stable song identity: ISRC / video id / normalised artist+title+duration,
   the same identity the importer already matches on), then settings, then history and statistics.
3. **macOS**: build on a Mac or macOS CI; fix window chrome, shortcuts, mini player; signed + notarized DMG.
4. **Android**: Tauri mobile project, native player plugin, mobile shell, SAF storage.
5. **iOS**: same shell, AVPlayer plugin, document picker, TestFlight.
6. Cross-platform testing, performance, packaging and updates.

## 7. Features that cannot work identically everywhere

- Streaming catalogue, autoplay radio and catalogue downloads: desktop only (section 2).
- Mini player: desktop only (phones have the lock screen and notification instead).
- DSP/EQ and visualizers on phones: reimplemented natively, will differ.
- Folder scanning by path: phones use pickers and granted permissions.
- In-app updater: Windows and macOS only.

## 8. The account server

**Status (2026-12-22): built and tested locally, not live yet.** Until `node dev.mjs server deploy --yes` and the move of the
existing accounts, `https://frost-accounts.frostmusic.workers.dev`, the address built into every app, still leads to
the standalone server on the owner's computer. Don't deploy before moving the accounts: the new server starts empty.

It is made for Cloudflare's free plan and keeps that address: `frost-account/worker/`. A Worker passes requests to one Durable Object, which holds all accounts in its own
SQLite database. The rules and the Argon2id hashing are the same Rust code as the standalone server's, compiled to
WebAssembly, and the same end-to-end tests run against both (`node dev.mjs server test`).

- **Put a change live**: `node dev.mjs server deploy --yes` (signs in to Cloudflare the first time). Accounts stay.
- **Free limits**: 100,000 requests, 5 million rows read and 100,000 rows written a day, 5 GB stored. Past a daily
  limit, sign-in and sync fail until midnight UTC; nothing is charged and signed-in apps keep working offline.
- **Speed**: one object answers everything, roughly ten sign-ins a second.
- **Going back in time**: Cloudflare keeps 30 days of history of the database (point-in-time recovery). For a copy of
  your own: `npx cf durable-objects export --worker frost-accounts --class Accounts --name accounts`. It holds hashes
  and usernames, so keep it private.
- **Making an admin**: only the owner can, in the Cloudflare dashboard (Durable Objects, Data Studio, object
  `accounts`): `UPDATE users SET admin = 1 WHERE username_key = '<name in lower case>'`.
- Rate limits are stored with the accounts, so a restart doesn't forget failed sign-ins.

### The standalone server

The same service as one program with a SQLite file, for hosting it yourself.

Running it (Linux server, as a non-root user):

```
cargo build --release -p frost-account --features server --bin frost-account-server
frost-account-server --db /var/lib/frost/accounts.db --listen 127.0.0.1:8787 --trust-proxy
```

Caddy in front, which obtains and renews the TLS certificate:

```
accounts.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

Back up `/var/lib/frost/accounts.db` nightly (`sqlite3 accounts.db ".backup /backups/accounts-$(date +%F).db"`).
The database holds Argon2id hashes and SHA-256 token hashes only; a copy can't be used to sign in, but it
does list usernames, so keep backups private. Rate limits are kept in memory and reset when the server restarts.

## 9. Phase 2 status (sync)

Synced from the moment someone signs in (each device can turn it off, and keeps that choice): playlists, liked songs, and the look (theme,
palette, colours, glass, motion, visualizer and record settings) plus shuffle, repeat and autoplay.
Each device keeps its own volume, audio output, equalizer/DSP, folders, window placement and history.

- **Server**: records `(account, kind, key, rev, data)`; every write gets a new revision; a write made on
  an old revision is refused with the current record (no silent overwrite). Pull is paged; a server
  that knows less than the device (restored backup, account re-created) tells it to merge afresh.
  Limits: 2 MiB per record, 500 changes per push, 64 MiB per account. Deleting the account deletes it all.
- **Song identity**: streamed songs by video id; files by normalised artist + title, matched to the
  local copy of closest length. Music files are never sent, only title, artist, album, length and, for
  streams, the public thumbnail URL. Two different files with the same artist and title count as one song.
- **Merging** (`frost-account/src/sync.rs`): playlists three-way (both sides' additions and removals
  kept; if both reorder, the other side's order wins); likes per song (a like or unlike made here since
  the last sync is kept); settings per key; a playlist edited on one device and deleted on another is kept.
- **Songs a device doesn't have** stay in the synced playlist and are shown as "N songs aren't on this
  device"; streamed songs are added to the device's library so they play.
- **Offline**: a run compares the library with what was last synced, so offline edits are sent on the
  next run; the Account page shows how many are waiting.
- **Not yet synced**: listening history, play counts and statistics (planned as per-device counters
  summed across devices), queue contents. Synced data is stored on the server unencrypted (protected by
  TLS in transit and the account's access control), not end-to-end encrypted.
