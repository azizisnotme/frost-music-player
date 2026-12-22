# Frost Music Player (Rust + Tauri 2)

A Windows desktop music player (with early Android and iPhone test builds, see [Phones](#phones-test-builds)): your local library, YouTube streaming through yt-dlp (which Frost downloads and keeps up to date by itself), synced lyrics, playlists, a universal playlist importer, a Discover page built on public catalogue data, a live audio visualizer, a floating mini player, and downloads of openly licensed music from the Internet Archive.

## What changed in 2.6

- **Karaoke lyrics.** With word-timed lyrics the current word fills left to right, sung words stay lit and upcoming words stay muted. Line-timed lyrics light the whole line (word estimates are an opt-in setting). The offset box takes exact milliseconds. Sync maths is tested in `node tests/lyrics-sync.test.js` against real word-timed lyrics.
- **3D turntable.** The vinyl visualizer can be angled: drag it, use the arrow keys on it, Ctrl+wheel or pinch to zoom, double-click or 0 to reset. Settings hold the angles, perspective, shadow and an automatic camera drift.
- **Layout:** a navigation rail on the side, the page in the middle, and a full-width transport deck at the bottom with a large play button. Settings › Navigation puts the buttons on the top, the side or the bottom. Settings › Show the player panel brings back the old left panel. On first start, 2.6 switches to the rail and the deck once; both can be switched back.
- **Lyrics:** word-by-word highlighting when the source has word times (LRCMux, and enhanced `.lrc` files with `<mm:ss.xx>` tags), line highlighting otherwise. The source label says which. Lyrics stored in the file's own tags are used too, and **My lyrics…** in a song's menu takes pasted words or a `.lrc`/`.txt` file, which then win over every other source for that song. A timing offset (−5 s to +5 s) is saved and can be changed while a song plays.
- **Visualizer styles:** Spectrum (mirrored bars, bass in the centre), Waveform, Aurora (layered light over the spectrum), Halo (the cover in a ring of light), Crystal (a six-fold ice crystal grown by the spectrum), Nebula (light clouds that fill the page) and Vinyl. All of them draw only the analyser data of the audio that is playing: bass, mids and treble each drive their own parts, with smoothing and a slow automatic gain, so silence stays flat. A band style runs under the cover and in its own strip on the lyrics pages; a round style takes the cover's place or stands beside the lyrics; Nebula fills the background. Changing the style crossfades from the last frame. Settings › Visualizer has colours, glow, speed, sensitivity, bass/mid/treble response, particles, size, backdrop, position, full-screen behaviour and a reset.
- **Vinyl visualizer:** a spinning record with the album cover on its label (or the artist and title when there is no cover), and a tonearm that follows the song. A new cover fades in on the label. Size, speed, lighting, background and quality are in Settings › Visualizer.
- **Song colours** (`dist/artwork.js`): each cover is read once (96 px, cached across launches) for its main colours, weighted by area and colourfulness. Accents, glow, tint and the visualizer glide to them over about a second and stay readable on the navy base; covers without a clear colour keep the chosen palette, and a song that changes before its cover is read never gets the old one. Settings › Appearance has six palettes plus custom colours, background tint, glow, saturation, frosted glass, background effects, animation intensity, reduced motion, snowfall intensity and a reset.
- **Letterboxed covers:** YouTube thumbnails often come as 4:3 frames with black bars around the picture. The same read finds uniform bars in a non-square image and the page shows only the picture (CSS `object-view-box`); files are never changed. Square covers are never trimmed, so a designed border stays.
- **Settings:** changes apply in place without reloading the page. Sliders have number boxes, and out-of-range values are clamped with a message.
- **Search:** runs on Enter or the arrow button, not on every key. Clearing the box goes back to the search page.
- **Explore:** Search and Discover are one page. Without a query it shows the charts, genres and recommendations; with one it shows results with filters. The old Discover links open Explore.
- **Home:** a "listening room" header with the current or last song, Resume, Shuffle my library, and real numbers (songs played this week, library size, most played artist).
- **Record sleeves:** album, song and playlist cards show a record peeking out of the sleeve, and it slides out on hover.
- **Sleep timer:** the moon button in the player bar cycles off, 15, 30 and 60 minutes, and end of this song. It fades out over 8 seconds before pausing.
- **Importer:** a Liner entry. Liner has no documented export, so Frost reads the original public links or a pasted track list instead.

## Look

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

## Phones

The same app with a phone layout and the phone's own audio player (`frost-player/`: Media3 on Android, AVPlayer on iOS). Music goes on with the screen off, with lock-screen, notification and headset controls, and pauses for calls.

| | Android 7+ (arm64) | iPhone and iPad |
|---|---|---|
| Get it | `Frost-Music-Player_<version>_android-arm64.apk` on the [latest release](https://github.com/azizisnotme/frost-music-player/releases/latest) | `Frost-Music-Player_<version>_ios-unsigned.ipa` on the same page. It is **unsigned**: an iPhone refuses it until you sign it |
| Install | Open the APK and allow *Install unknown apps* ([docs/ANDROID-TEST-BUILD.md](docs/ANDROID-TEST-BUILD.md)) | Sign it with your own Apple ID, for example through Sideloadly; with a free Apple ID it stops opening after 7 days ([docs/IOS-TEST-BUILD.md](docs/IOS-TEST-BUILD.md)) |
| Updating | From 2.14 on Frost updates itself. From 2.13: open the newer APK once; your library stays. Test builds from before 2.13 had other keys: uninstall those first | Sign and install the new IPA the same way |

Not on phones: equalizer and visualizer (the phone's player does the decoding), playlist export, watching folders (*Find my music* reads the device's music instead) and the floating player. What was tested, and on what, is in the two documents above.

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
- User data lives in `%APPDATA%pp.frost.desktop`, never in the install folder; uninstalling leaves it and the music alone. A library file SQLite can't read is renamed to `frost-library.damaged-<time>.sqlite` (never deleted) and a fresh library starts.
- A rescan keeps the row (likes, plays, playlists) of a file that was renamed or moved inside the scanned folder: same size, modification time, duration, title and artist.
- Animation budget: the visualizer and lyrics draw at about 30 fps, whatever the monitor's refresh rate. `offScreen()` in `app.js` is the one place that decides whether the main window can be seen (minimized, hidden, or the page hidden); while it is off screen, the visualizer, word-synced lyrics and snowfall ask for no frames at all, the audio carries on, and they resume when the window comes back. The mini player keeps its own visualizer. Continuous CSS animations stay off the blurred panels, because each one repaints the panel every frame.

## Universal import: what is supported

| Source | How | Tested |
|---|---|---|
| Deezer playlists and albums | Link (public API) | Live |
| YouTube and YouTube Music playlists | Link (yt-dlp), or the Google Takeout playlists CSV | Live |
| SoundCloud sets, Bandcamp albums | Link (yt-dlp) | Live |
| Spotify | The `Playlist1.json` from the account data download, or a CSV from a playlist exporter. Links are not readable without a registered developer app. | Sample files built from the documented formats |
| Apple Music / iTunes | “Export Playlist” as XML or Unicode text, or a whole `Library.xml` | Sample files |
| TIDAL, Amazon Music, Last.fm, others | CSV or a pasted track list | Sample files |
| Files | M3U, M3U8, PLS, XSPF, CSV, TSV, JSON (Frost and generic), XML, text | Unit tests |
| Other web pages | schema.org `MusicPlaylist` data or a linked playlist file | Unit tests |

There is no account sign-in: none of these services lets a desktop app read playlists without its own registered developer credentials, and Frost never asks for passwords. Every track is matched against the library first (title, artist, album, duration, ISRC), then the streaming catalogue, and the preview shows each match with its confidence before anything is created.

## Sound

- **Path.** The browser engine (WebView2) decodes each track and converts it once to the output device's sample rate. Frost then runs one Web Audio graph for the whole session: `<audio>` → analyser (visualizer) → `frost-dsp`, an AudioWorklet (`dist/dsp.js`) on the audio thread → output device → Windows' mixer. Frost does no resampling of its own, and the output isn't bit-perfect: volume and effects change the samples.
- **Volume** is a single stage inside `frost-dsp`, on a decibel curve: each 10 % step is 4.8 dB, 50 % is −24 dB, 0 % is silence and 100 % is unity gain (never boosted). Before this change the slider set a plain amplitude, so 20 % was only −14 dB. A volume saved that way moves to the same loudness on the new curve once. Volume changes ramp over about 15 ms, so they don't click.
- **Effects**, in signal order:
  - equalizer: ten peaking bands (31 Hz to 16 kHz, Q 1.41, ±12 dB) behind an automatic preamp. The preamp is the highest point of the combined response from 20 Hz to 20 kHz, taken off before the bands, so a boost changes the tone and never the level. Band changes glide over 20 ms. Presets: Flat (off, the default), Bass boost, Vocal, Treble, Loudness;
  - bass harmonics: Chebyshev 2nd and 3rd harmonics of the band below 60 Hz, kept within 60–250 Hz;
  - stereo width: mid/side, with the side signal below 300 Hz never widened;
  - headphone crossfeed: bs2b's filter design, 700 Hz, 2–9.5 dB feed;
  - master volume;
  - a peak limiter: 5 ms look-ahead, 2 dB soft knee, 120 ms release, configurable ceiling (−0.3 dBFS by default).

  A loudness keeper (3 s time constant) can only lower the level that bass and width add, never raise it. Every parameter ramps over 15–20 ms. The limiter's delay is always in the path, so turning effects on or off never shifts the timing; lyrics allow for it.
- **Graph lifetime.** The `AudioContext`, the analyser and the worklet are created once, at the first song, before its audio starts (`ensureGraph`, then `await dspReady`), and live until Frost closes. Tracks change by changing the `<audio>` source; the graph and every setting carry over, so effects and volume never reset between songs. If the worklet can't load, a plain `GainNode` applies the volume and the diagnostics say effects are unavailable.
- **Volume smoothing** happens per sample inside the worklet (a one-pole ramp, about 15 ms) rather than through `AudioParam` automation. The settings reach the audio thread as port messages, which keeps volume, effects and limiter in one place and makes mute land on exactly 0. The `GainNode` fallback uses `setTargetAtTime`.
- **WebView2 limits.** Streams reach the graph through Frost's localhost relay, which sends CORS headers. A cross-origin source without them would play silently through Web Audio, so Frost never plays one. The engine picks the output rate and buffer size; Frost can't request exclusive mode or bit-perfect output. `DynamicsCompressorNode` is not used, because it has no adjustable look-ahead; the limiter is Frost's own.
- **Tested** with `node tests/dsp.test.js` (curve, each effect, equalizer response, preamp and glide, limiter ceiling, bad input, speed) and in the app, by playing generated tones through the real graph and measuring after the worklet. For example, the Bass boost preset put 125 Hz 5.4 dB above 1 kHz, and nothing rose above the input.
- **Presets** set the three effects: Neutral (all off, the default), Balanced, Bass Enhanced, Wide Soundstage and Headphone Listening.
- **Diagnostics.** Settings › Advanced Audio › Audio diagnostics shows the output rate, buffers, active effects, master gain, peaks before and after the limiter, gain reduction and any clipped or invalid samples. Values are measured on the audio thread only while that section is open. The browser engine doesn't report the source's sample rate, so the panel says so.
- **Windows audio thread.** Frost doesn't own an audio output thread: WebView2's audio service runs it. Its engine (`msedge.dll`) imports `AvSetMmThreadCharacteristicsW` and contains the `Pro Audio` MMCSS task name, as Chromium's WASAPI output does. Frost adds no MMCSS registration of its own, because no Frost thread produces audio.

## Offline and storage

**What can be kept permanently, by source:**

| Source | Kept offline permanently? |
|---|---|
| Your own files (music folders, imported files) | Yes. They are already on disk, and Frost never deletes them. |
| Internet Archive downloads (Downloads page) | Yes, but only items under a Creative Commons or public-domain license. Items carrying any other rights statement, such as "In Copyright", are no longer offered. |
| Streamed YouTube songs | No. YouTube audio is never downloaded or kept. A song is *Available offline* only when Frost finds the **same recording** on the Internet Archive under one of those licenses and downloads that file instead. |
| Deezer and Apple | No: catalogue data only. Their 30-second previews aren't songs and aren't kept. |
| The streamed-audio cache | No. It is temporary (at most 600 MB, oldest removed first). A song in it may still play offline, but it is labelled *Needs internet*, because the cache can drop it at any time. |

- **Offline playlists.** *Make available offline* on a playlist looks for an openly licensed copy of each streamed song. Matching uses the replacement rules: every title word, the same artist, no other version (live, cover, remix, acoustic and the like, plus albums that look like concerts or sessions), and a known length within 5% (at least 6 s). The copy downloads into `offline/` in the data folder, with pause, resume and cancel on the Downloads page. Each song shows *Available offline*, *Needs internet*, *Downloading* or *Failed*, and the reason on hover. The playlist shows "N of M available offline" and which songs will be skipped. It never says "downloaded" while any song still needs the internet. Frost says when no authorized version exists. *Search again* retries; songs with no copy are otherwise checked again after 7 days.
- **Keep offline** on a single streamed song does the same, independently of playlists.
- **Ownership.** An offline copy belongs to the playlists marked offline that contain the song, and to a single-song *Keep offline* (tables `offline_files` and `offline_owners`). Removing the song from a playlist, deleting the playlist, turning offline off or removing the song from the library drops that claim in the same database transaction. The copy is deleted only when no claim is left, and only if it is inside `offline/`. Your own files and Archive downloads are never touched. Removing a song also deletes its stream-cache audio when no other song uses that upload.
- **Covers offline.** A streamed song's cover is saved to `art/yt-<id>.jpg` when the song is added (and at startup for older ones), from the YouTube, Deezer, Apple or Archive image hosts only; a cover from any other host is replaced by YouTube's own for that video. Offline, a cover that was never saved is hidden instead of showing a broken image.
- **Offline playback.** One connection state (`dist/net.js`) covers the whole app: online, connecting, offline, reconnecting or failed. Frost is offline when the system reports no network or none of three hosts answers in 5 s, and it checks again by itself. A strip that can be dismissed says so; nothing covers the app, and every network command has a time limit. Offline, it plays files, offline copies, and whatever is still in the stream cache. It skips songs that need the internet and says so. Autoplay picks only songs that play offline.
- **Tested** with Frost's network blocked: a dead proxy for WebView2, Frost's HTTP client and yt-dlp. The PC's adapter stayed connected, because this machine's tools need it. The mixed playlist had a local file, an Archive download, "Monkeys Spinning Monkeys" (streamed from YouTube, with a CC BY-ND 4.0 copy found at 100%), "Numb" (no authorized copy, in the stream cache) and "Tough" (no authorized copy, not cached). The file, the download and the licensed copy played; "Numb" played from the cache while labelled *Needs internet*; "Tough" was skipped. With the song in two offline playlists, removing it from one kept the copy and removing it from the other deleted it. Deleting both playlists while the song was kept on its own also kept it, and releasing it deleted the copy. Neither file was ever touched.

## Playing a song vs playing a collection

- **A song** (from search, Explore, Most popular, a Home shelf, Jump back in, a menu's *Play now*) plays on its own. Your queued songs come next, then autoplay keeps going with similar songs.
- **A collection** (a playlist, an album, Liked songs, an artist, the library, *Play the chart*) plays in its own order and stops at its end. Autoplay adds nothing to it, unless Settings › Playback › *Continue after playlists and albums* is on; then similar songs follow the last one.
- **Add to queue / Play next** put a song right after the current one (after any songs you queued earlier), in front of the rest of the collection and of autoplay's picks. The collection's order is untouched.
- The queue remembers which kind it is across restarts.

## Autoplay

After a song you picked, Frost keeps playing songs similar to it (`dist/radio.js`).

- **Genre first.** The seed's genre is the one Deezer files its album under, else Apple's (public iTunes Search), else the file's tag. Each candidate's genre is checked the same way on its own album. Same genre ranks highest (a little more when the sub-genre tag matches too), then a neighbouring genre (rock, alternative and metal; pop and dance; electro and dance; rap and R&B; and so on), then unknown, and a different genre almost never. Genre outweighs where a candidate came from.
- **Candidates, in order of preference:** the seed artist's Deezer radio mix, the top songs of related artists, a few of the seed artist's own, Deezer's chart for the seed's genre, and library songs by related artists or in the same genre. When those run out it widens: the neighbouring genres' charts, then the overall chart and the whole library. It doesn't stop at "couldn't find" while a source is left.
- **Seasonal songs** (Christmas and the like) are left out unless the seed is one: Deezer's genre charts are full of them in December.
- **Scoring:** genre, where the candidate came from, release year, loudness (Deezer's `gain`), tempo when known, popularity, your likes and plays of the artist, your skips (a radio song skipped in its first 30 s counts), and variety (an artist just played waits; the seed artist comes back only now and then). The pick is weighted among the best three, so two sessions differ.
- **Never the same song.** A candidate is dropped when it matches the seed or anything heard this session by catalogue id, ISRC, the upload it plays from, or normalised title and artist. Versions are stripped from both ("(Official Video)", "- 2011 Remaster", "[Live]", "feat.", "Artist - " prefixes, "VEVO" and "- Topic" channels, a leading "The"). The playable match is checked again after it resolves.
- **Queue.** Three songs are kept ready ahead, found as soon as a song starts. They sit after the songs you queued, marked *Up next* and *Radio*, under *Queue › Autoplay*, which names the seed and its genre. Each has Play, More like this (autoplay follows that song from then on; it keeps its place in the queue, and only the radio songs after it are replaced), Not interested (never picked again, its artist less often) and remove. Autoplay is off while Repeat all is on, and can be turned off in the queue or in Settings › Playback.
- **Never stuck.** Each search has a time limit (20 s to match a song, 75 s per pass). *Finding similar songs* shows only while a search is really running. If one fails, the queue says why, keeps everything already queued, offers *Try now*, and retries by itself after 10, 30, 60 and 120 s. At the end of the queue Frost waits at most 30 s for a pick, then stops with a message instead of hanging. Pressing Next again while it waits does not stack more skips, and if you play something else meanwhile the wait is dropped.
- **Search no longer blocks it.** Searching uses its own yt-dlp failure counter. Before, a few failed searches put song matching into a 45 s cool-down too, which is what left autoplay on "Finding similar songs" and then "couldn't find" after searching during playback.
- **Only real songs:** a candidate is queued only after it has been matched to something Frost can play (a library song, or a stream judged by the replacement rules). Offline, only songs already playable offline are picked.
- **Tested** with `node tests/radio.test.js` (80 checks), and in the app (test library, 2026-12-12). Seeds and what Deezer files the three picks under:
  | Seed | Seed genre | Picks (Deezer's genre for each; "?" = the check couldn't find the song on Deezer) |
  |---|---|---|
  | Foo Fighters, "Everlong" | Rock | The Darkness (Rock), Pearl Jam (Rock), Audioslave (?) |
  | The Smashing Pumpkins, "1979" | Alternative | Placebo (Alternative), Pixies (Alternative), Radiohead (Alternative) |
  | Metallica, "Enter Sandman" | Metal | Iron Maiden (?), Machine Head (Metal), Rammstein (?) |
  | Dua Lipa, "Levitating" | Dance | Selena Gomez (Pop), Rudimental (Dance), Sia (Electro/Dance/Pop) |
  | Daft Punk, "One More Time" | Electro | Flight Facilities (Electro), DJ Mehdi (Electro), Sébastien Tellier (Electro) |
  | Kendrick Lamar, "HUMBLE." | Rap/Hip Hop | JAY-Z (?), Rae Sremmurd (Rap/Hip Hop), Quavo (Rap/Hip Hop) |

  Three searches typed while a pick was being found: three picks ready in 8.5 s. With the catalogue and library cut off: *failed* in 1.3 s with *Try now*, the queue kept; *Try now* recovered three picks. No repeats and no artist twice in a row in any run.

## Mini player

A separate window (`src-tauri/src/mini.rs`) that holds no audio: it sends every action to the main window and mirrors its state.

- **Window.** It is a Windows tool window (`WS_EX_TOOLWINDOW`, no `WS_EX_APPWINDOW`), so it has no taskbar button and isn't listed in Alt+Tab. It is created with `focused(false)`, so it opens without taking the keyboard from the app in use, and clicking it still works normally. It isn't an owned window, because owned windows hide when their owner minimizes, and minimizing Frost is exactly when it opens.
- **Position.** It is anchored 16 px inside a corner of the monitor's work area (bottom right by default). Every second it rechecks the monitors, so a resolution change, a moved taskbar or an unplugged monitor puts it back in a visible corner. Dragging it snaps it to the nearest corner. With *Remember position* on, that corner and monitor are saved.
- **Layouts:** Standard, Compact and Artwork. Settings › Mini player also has the on/off switch, always on top, opening when Frost is minimized, position and remember position.

## Finding and playing songs

- **Search** asks two sources at once and merges them: a public Piped mirror (YouTube Music's song entries) and YouTube itself through yt-dlp, from your own connection. The mirror searches from its own country, so some of its entries are blocked here; the yt-dlp results are what plays here. Results that contain every word of the query, from the artist's own channel, come first; live, cover and remix uploads the query didn't ask for come later.
- **Availability.** The top six results are checked in the background, three at a time. A result shows *Replaced* when its upload doesn't play here and another upload of the same recording will, or *Unavailable* when nothing matched. The next song in the queue is settled while the current one plays.
- **Replacements.** When YouTube refuses an upload for good (removed, private, blocked in your country, age-restricted, members-only, no audio), Frost searches `artist title` and `artist title official audio` at once and judges every result (`frost-core/src/matching.rs`). It needs every word of the title, the same artist (the channel or the title naming them), no other version (live, cover, remix, karaoke, instrumental, slowed, sped-up, nightcore, acoustic, a labelled "… Version" or "… Session"), and the same length (within 10%, at least 15 s; the official audio of a music video may be up to a quarter shorter). It prefers YouTube Music's own track, then the artist's channel, then official audio and an exact length. Temporary problems (network, a YouTube bot check, engine errors) are retried once and never trigger a replacement.
- **Identity.** A streamed song is identified by the upload it was added from. Its replacement is stored separately (`sources` table in `frost-library.sqlite`, with confidence, both titles and when it was last checked), so title, artist, likes, plays and playlists never move. A replacement that stops working is searched for again. A song with no match is not searched again for six hours unless you play it again.
- **Diagnostics.** Settings › Playback diagnostics opens a report covering every song whose original upload didn't play: why, what was searched, every result with its score and the reason it was accepted or rejected, and what plays instead.
- **Sources that play audio:** your own files; YouTube (through yt-dlp); and openly licensed Internet Archive downloads. Deezer and Apple are used only for catalogue data (charts, Most popular, genres, covers); their tracks play through a matched YouTube upload or a library file. Nothing bypasses region locks, sign-ins or DRM: an upload that is blocked here is replaced by one that isn't, or reported as unavailable.

## Releases and updates

Frost updates itself from GitHub Releases with Tauri's updater. Every update is signed; the app carries the public key (`plugins.updater.pubkey` in `tauri.conf.json`) and refuses a file whose signature doesn't match. With Settings › Update automatically (on by default) it looks a few seconds after launch and every 6 hours, downloads and verifies a new version in the background, and installs it when Frost is closed. *Check for updates* does it at once: *Install and restart*, *Later*, or *Skip this version*. The MSI installs in passive mode; `%APPDATA%\app.frost.desktop` (library, playlists, settings) is never touched.

Phones ask GitHub's API for the latest release (`frost-core/src/update.rs`) and keep a download only if its size and SHA-256 match. **Android** installs it while Frost is out of sight and nothing plays; Android itself refuses an APK signed with another key, asks once to allow Frost to install apps, and before Android 12 asks each time. An **iPhone** app can't replace itself: Frost says a new version is out and opens the release page. A phone sees a release only once its APK or IPA is attached (`node dev.mjs release phones --yes`).

One-time setup:

1. Create the GitHub repository. The update address is `https://github.com/azizisnotme/frost-music-player/releases/latest/download/latest.json`; if the repository has another name, change `plugins.updater.endpoints` in `src-tauri/tauri.conf.json`.
2. Add two Actions secrets (Settings › Secrets and variables › Actions):
   - `TAURI_SIGNING_PRIVATE_KEY`: the contents of `~/.tauri/frost.key`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the contents of `~/.tauri/frost.password`
3. Move the backup key (`~/.tauri/frost-backup.key` and `frost-backup.password`) somewhere offline and separate from the main key, such as a USB stick or a password manager, then delete it from this PC.

### If a key is lost

Frost trusts two keys: the main one (`plugins.updater.pubkey` in `tauri.conf.json`) and a backup (`BACKUP_PUBKEY` in `src-tauri/src/update.rs`). An update signed by either installs by itself.

- **Main key lost:** put the backup key and its password into the two secrets, then release as usual. Installed copies accept it. Then generate a new pair (`cargo tauri signer generate -w ~/.tauri/frost.key`), set its public key as `pubkey` in `tauri.conf.json`, and release once more with the backup key. From then on everyone trusts the new main key and the backup again.
- **Backup key lost:** generate a new backup pair, replace `BACKUP_PUBKEY`, and release with the main key.
- **Both lost:** remove the secrets and tag a release anyway. The workflow publishes the MSI with an empty signature. Installed copies notice the new version but refuse to install it by themselves, because they can't verify it; they show *Open download page*, and running the new MSI upgrades in place and keeps all data. That release carries new keys, so automatic updates work again from there.

Frost never installs an update it can't verify. The fallback is always the user downloading the installer from the release page themselves.

To release: `node dev.mjs version patch` (or `minor`), commit, push, wait for CI, then `node dev.mjs release --yes`. When that is published, `node dev.mjs release phones --yes` adds the APK and the IPA. Both only check when `--yes` is left out. The workflow checks that the tag matches the version, builds and signs the MSI, writes `latest.json`, and publishes the release with all three files.

## Sizes

Measured on the 2.7.0 build: the source is about 1 MB, the MSI about 4 MB, the installed app about 9 MB, and yt-dlp (downloaded on first run, kept in the data folder) about 40 MB. `target/` is Cargo's build cache: several GB after a debug and a release build, safe to delete with `cargo clean` and rebuilt on the next build. It is not part of the app.
