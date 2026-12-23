# Developing Frost

How the code is laid out and how to build it. Publishing a version is in [RELEASING.md](RELEASING.md); the phone and account-server design is in [CROSS-PLATFORM-ARCHITECTURE.md](CROSS-PLATFORM-ARCHITECTURE.md).

## Build on Windows

Needs Rust (stable), Visual Studio Build Tools ("Desktop development with C++"), WebView2 (already on Windows 10 and 11) and Node 18+ for the frontend checks. There is no npm step: `dist/` is plain JS.

All developer commands are in one file, with nothing to install. `node dev.mjs` lists them.

```
node dev.mjs doctor               # what this computer has and lacks, and how to get it
node dev.mjs setup                # the small Android build parts Android Studio lacks
node dev.mjs run                  # start Frost with its own empty library and sign-in
node dev.mjs logs                 # follow the dev copy's log (--installed: the installed Frost's)
node dev.mjs check                # everything CI checks (--fast: without the Rust tests)
node dev.mjs test net             # one test file; or js, rust, live (real network), or a Rust test's name
node dev.mjs build windows        # the MSI, into release/ (signed for the updater if the key is in ~/.tauri)
node dev.mjs build android        # the signed arm64 APK, into release/
node dev.mjs android run          # debug build on the connected phone or an emulator; also log, shot, stop
node dev.mjs android js "S.queue" # run code in the page of that debug build
node dev.mjs server test          # the account server: local tests of both versions; server deploy puts it live
node dev.mjs version patch        # set the next version everywhere
node dev.mjs release              # check that this version can be published; --yes publishes it
```

`run` uses the data folder `app.frost.desktop.dev`, and debug builds keep their sign-in apart, so an installed Frost's library and account stay untouched. Plain `cargo tauri dev` opens the **real** library.

### Runtime dependencies

None for the user to install. WebView2 ships with Windows 10 and 11 (the installer fetches it if it is missing). **yt-dlp** is only needed for online songs: on first launch Frost downloads the official Windows build (`yt-dlp_win.zip`, about 24 MB) from yt-dlp's GitHub releases, checks it against the release's `SHA2-256SUMS`, unpacks it into `%APPDATA%\app.frost.desktop\bin\yt-dlp` and runs `-U` once a day. A missing or damaged copy is fetched again; Settings › Streaming engine › Repair does it on demand. No Python, no PATH changes, nothing outside Frost's own folders. Local music plays without it.

The MSI installs per-user (no admin prompt) to `%LOCALAPPDATA%\Frost Music Player`. User data lives in `%APPDATA%\app.frost.desktop`: `frost-library.sqlite` (library, playlists, settings, queue, download history), `frost-cache.sqlite` (search and lyrics cache), `art/` (extracted covers), `audio/` (streamed-audio cache).

## Folder layout

| Path | What it is |
|---|---|
| `frost-core/` | The engine. `search`, `audio`, `stream`, `blob`, `lyrics`: YouTube search, audio resolve, local stream relay and lyrics (unchanged from the original backend). `library`: SQLite library, folder scanning (tags and cover art through `lofty`), playlists, play stats, favorites, UI state. `playlist`: M3U/M3U8/PLS/Frost JSON parse and write. `download`: Internet Archive search and the download manager. `import`: format detection, link providers and track matching for Universal import. `catalog`: cached, host-restricted access to Deezer's public API and Apple's RSS charts. |
| `src-tauri/` | The app shell. Opens the frameless window, serves `dist/`, exposes the commands below. `src/lib.rs` holds the app (`run()`), which phones load as a library; `src/main.rs` only calls it. |
| `frost-player/` | Tauri plugin with the phones' player: `android/` (Kotlin, Media3 service), `ios/` (Swift, AVPlayer). It holds a window of the queue, because a phone stops the page when the screen is off. |
| `src-tauri/wix/main.wxs` | Tauri's stock MSI template with one change: a per-user install (no admin prompt). |
| `.github/workflows/build.yml` | Windows CI: format, clippy, tests, the MSI, and a signed GitHub Release on a `v*` tag. |
| `.github/workflows/ios-ipa.yml` | iPhone test build: an unsigned IPA on a macOS runner, on pushes to `main` or by hand. |
| `.github/workflows/android-apk.yml` | Android test build: an arm64 APK on an Ubuntu runner, signed with a throwaway key, on pushes to `main` or by hand. |
| `dev.mjs` | The developer commands: run, check, build, phone tools, version and release. |
| `tests/` | `lyrics-sync.test.js` checks the karaoke maths against real word timings (`tests/data`, lyric text replaced by placeholders). `dsp.test.js` measures the audio processing (`dist/dsp.js`). `radio.test.js` checks autoplay's song identity, duplicate rules, scoring and variety (`dist/radio.js`). `net.test.js` checks the connection states and time limits, `native-audio.test.js` the phone player's page side, `artwork.test.js` the cover analysis. |
| `dist/` | The UI, plain JS with no build step: `index.html`, `app.css`, `app.js`, `discover.js` (Discover and catalogue pages), `importer.js` (Universal import), `net.js` (connection state), `native-audio.js` and `mobile.js` (phones only), `viz.js` (visualizer drawing, shared with the mini window), `artwork.js` (cover colours and letterbox detection), `mini.html`/`mini.js` (floating mini player) and `fos-lyrics.js` (LRCMux → LRCLIB → lyrics.ovh). |

## Commands the UI calls

Original engine: `music_search`, `music_lyrics`, `audio_base`, `audio_resolve`, `win_minimize`, `win_toggle_max`, `win_close`, `win_drag`.

| Area | Commands |
|---|---|
| Library | `library_all`, `library_scan(dirs, preferTags)` (emits `scan` progress), `library_import_files`, `library_remove` (rows and their unused cached stream audio, never files), `library_duplicates`, `track_fav`, `track_played`, `track_remote` (turns a streamed result into a library row) |
| Playlists | `playlist_list`, `playlist_create`, `playlist_rename`, `playlist_delete`, `playlist_set` (add, remove and reorder in one call), `playlist_export(id, path)` |
| Import | `import_analyze(kind: url, text or file, value)` → playlists found, `import_match(tracks)` (emits `import` progress), `import_cancel` |
| Catalogue | `catalog_get(url)` (Deezer API and Apple RSS only, cached: charts 3 h, searches 24 h, the rest 7 days, stale copy when offline), `catalog_resolve(track)` (library first, then a stream) |
| Player | `lyrics_local(path)` (a `.lrc` or `.txt` beside a library file, else the lyrics in its tags), `library_clear_history`, `mini_open` (floating window, `mini.html`; it mirrors `mini-state` and sends `mini-ctl` back, so there is one playback engine) |
| Downloads | `dl_search`, `dl_item`, `dl_list`, `dl_check` (duplicate check), `dl_enqueue`, `dl_pause`, `dl_resume`, `dl_cancel`, `dl_clear`, `dl_limit` (emits `dl` job updates) |
| App | `state_get`, `state_set`, `pick_folder`, `pick_files`, `pick_save`, `reveal`, `app_info`, `cache_clear` |
| Offline | `offline_status([id, kind, path])` (device, missing, saved, downloading, failed, none, cached or online per song, with the reason), `offline_playlist(id, on)`, `offline_keep(id, on)`, `offline_retry(ids)`, `offline_lists`, `cache_orphans(remove)` (cached audio no song uses), `net_check` |

Adding a command means adding it to `generate_handler!` in `lib.rs`, to `COMMANDS` in `build.rs`, and an `allow-…` line in `capabilities/default.json`.

## Notes

- Local files play through Tauri's asset protocol; library folders are allowed at runtime, nothing else is.
- Downloads only fetch `https://archive.org/download/…` URLs of items under a Creative Commons or public-domain license. Files are never overwritten: a second copy is saved as `Name (2).mp3`.
- The page is served on port 47831 when it is free, so its origin (and the lyrics cache in `localStorage`) stays the same between launches.
- Playback formats are whatever WebView2 decodes: MP3, AAC/M4A, FLAC, WAV (PCM and float), Ogg Vorbis, Opus, WebM. A scan reports every other audio file by name instead of dropping it: WMA, AIFF, Apple Lossless in .m4a, compressed WAV, APE, WavPack, DSD and so on are listed as *skipped* with the reason, damaged files as *skipped (damaged)*, unreadable folders as *failed*. The full list is in Settings › Last import report (`last-import-report.txt` in the data folder).
- Streams play through the local relay (`audio_base`), which sends CORS headers, so the visualizer's Web Audio analyser reads real audio from files and streams alike. Volume is applied after the analyser, so the visualizer does not depend on it.
- User data lives in `%APPDATA%\app.frost.desktop`, never in the install folder; uninstalling leaves it and the music alone. A library file SQLite can't read is renamed to `frost-library.damaged-<time>.sqlite` (never deleted) and a fresh library starts.
- A rescan keeps the row (likes, plays, playlists) of a file that was renamed or moved inside the scanned folder: same size, modification time, duration, title and artist.
- Animation budget: the visualizer and lyrics draw at about 30 fps, whatever the monitor's refresh rate. `offScreen()` in `app.js` is the one place that decides whether the main window can be seen (minimized, hidden, or the page hidden); while it is off screen, the visualizer, word-synced lyrics and snowfall ask for no frames at all, the audio carries on, and they resume when the window comes back. The mini player keeps its own visualizer. Continuous CSS animations stay off the blurred panels, because each one repaints the panel every frame.

## Look and logo

- **Logo:** an ice musical note: faceted, frosted ice with fern-like frost and a few small shards. Everything is in `branding/`:
  - `png/frost-icon.png`: app icon, 1024 px, on a midnight-navy rounded tile (the exe, MSI, Start menu, taskbar and window icon).
  - `png/frost-logo.png`: the same note alone, transparent, 1024 px (the boot screen uses `dist/logo-full.png`, 256 px).
  - `png/frost-icon-small.png` and `png/frost-icon-small-{16,24,32,48,64}.png`: a simplified version with fewer facets and a thicker stem, for the ICO's small sizes; `png/frost-logo-small.png` is its transparent form (`dist/logo.png`, 128 px, used by the sidebar and the nav rail).
  - `png/frost-wordmark.png`: the note and "Frost", 1840×760, transparent.
  - `installer-dialog.bmp` and `installer-banner.bmp`: the MSI's welcome-dialog and banner art.

  To change the logo, edit `branding/gen-logo.mjs` (it writes the SVGs), render each size, then rebuild the icon set:

  ```bash
  node branding/gen-logo.mjs
  # needs a running Frost dev build with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222
  node branding/render.mjs branding/frost-icon.svg 1024 1024 branding/png/frost-icon.png   # and so on for each size above
  cargo tauri icon branding/png/frost-icon.png -o src-tauri/icons
  python branding/make-ico.py            # icon.ico with the simplified 16-48 px entries
  cp branding/png/frost-icon-small-32.png src-tauri/icons/32x32.png
  python branding/make-installer-art.py
  ```

- **Frost theme.** Midnight navy and deep frozen blue surfaces with ice-blue, pale cyan and a little lavender light; frosted-glass panels with a lit top edge; ice buttons, sliders and switches; faint crystal lines in two corners of the background. It is one layer at the end of `dist/app.css`, so every page and the mini player (`dist/mini.html`) follow it. The light theme uses the same structure in daylight colours. Artwork is never tinted or frosted over.
- **Snowfall** (`dist/snow.js`): about one flake per 38,000 px² (at most 60), drawn 20 times a second on one canvas. Settings › Motion › Snowfall intensity scales the count (up to 120). It stops when Frost is minimised or hidden, and is off with Settings › Motion › Snowfall, with Animations off, or with Windows' reduce-motion setting. It asks for a frame only when one is due: asking on every vsync kept the whole render pipeline at the screen's rate (180 Hz here). Measured on the release build, idle on Home: about 5% of one core with snow, under 1% without.
- **Explore › Most popular** replaces Editors' picks: Deezer's overall chart (`chart/0/tracks`) in its own order, numbered, with the No. 1 large and *Play the chart*. Under it, *Your most played* lists your own songs by their real play counts. Nothing is estimated. The chart is shown as Deezer has it, seasonal songs included.

## Sizes

Measured on the 2.7.0 build: the source is about 1 MB, the MSI about 4 MB, the installed app about 9 MB, and yt-dlp (downloaded on first run, kept in the data folder) about 40 MB. `target/` is Cargo's build cache: several GB after a debug and a release build, safe to delete with `cargo clean` and rebuilt on the next build. It is not part of the app.
