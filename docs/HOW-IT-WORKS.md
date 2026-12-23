# How Frost works

The details behind the features. For a short tour see the [README](../README.md); for building it, [DEVELOPMENT.md](DEVELOPMENT.md).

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

## Finding and playing songs

- **Search** asks two sources at once and merges them: a public Piped mirror (YouTube Music's song entries) and YouTube itself through yt-dlp, from your own connection. The mirror searches from its own country, so some of its entries are blocked here; the yt-dlp results are what plays here. Results that contain every word of the query, from the artist's own channel, come first; live, cover and remix uploads the query didn't ask for come later.
- **Availability.** The top six results are checked in the background, three at a time. A result shows *Replaced* when its upload doesn't play here and another upload of the same recording will, or *Unavailable* when nothing matched. The next song in the queue is settled while the current one plays.
- **Replacements.** When YouTube refuses an upload for good (removed, private, blocked in your country, age-restricted, members-only, no audio), Frost searches `artist title` and `artist title official audio` at once and judges every result (`frost-core/src/matching.rs`). It needs every word of the title, the same artist (the channel or the title naming them), no other version (live, cover, remix, karaoke, instrumental, slowed, sped-up, nightcore, acoustic, a labelled "… Version" or "… Session"), and the same length (within 10%, at least 15 s; the official audio of a music video may be up to a quarter shorter). It prefers YouTube Music's own track, then the artist's channel, then official audio and an exact length. Temporary problems (network, a YouTube bot check, engine errors) are retried once and never trigger a replacement.
- **Identity.** A streamed song is identified by the upload it was added from. Its replacement is stored separately (`sources` table in `frost-library.sqlite`, with confidence, both titles and when it was last checked), so title, artist, likes, plays and playlists never move. A replacement that stops working is searched for again. A song with no match is not searched again for six hours unless you play it again.
- **Diagnostics.** Settings › Playback diagnostics opens a report covering every song whose original upload didn't play: why, what was searched, every result with its score and the reason it was accepted or rejected, and what plays instead.
- **Sources that play audio:** your own files; YouTube (through yt-dlp); and openly licensed Internet Archive downloads. Deezer and Apple are used only for catalogue data (charts, Most popular, genres, covers); their tracks play through a matched YouTube upload or a library file. Nothing bypasses region locks, sign-ins or DRM: an upload that is blocked here is replaced by one that isn't, or reported as unavailable.

## Universal import

| Source | How | Tested |
|---|---|---|
| Deezer playlists and albums | Link (public API) | Live |
| YouTube and YouTube Music playlists | Link (yt-dlp), or the Google Takeout playlists CSV | Live |
| SoundCloud sets, Bandcamp albums | Link (yt-dlp) | Live |
| Spotify | Links, after signing in with a Spotify developer app of your own (its Client ID); or the `Playlist1.json` from the account data download, or a CSV from a playlist exporter | Sample files built from the documented formats |
| Apple Music / iTunes | “Export Playlist” as XML or Unicode text, or a whole `Library.xml` | Sample files |
| TIDAL, Amazon Music, Last.fm, others | CSV or a pasted track list | Sample files |
| Files | M3U, M3U8, PLS, XSPF, CSV, TSV, JSON (Frost and generic), XML, text | Unit tests |
| Other web pages | schema.org `MusicPlaylist` data or a linked playlist file | Unit tests |

Frost never asks for another service's password. Every track is matched against the library first (title, artist, album, duration, ISRC), then the streaming catalogue, and the preview shows each match with its confidence before anything is created.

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

## Lyrics, visualizer and layout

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

## Mini player

A separate window (`src-tauri/src/mini.rs`) that holds no audio: it sends every action to the main window and mirrors its state.

- **Window.** It is a Windows tool window (`WS_EX_TOOLWINDOW`, no `WS_EX_APPWINDOW`), so it has no taskbar button and isn't listed in Alt+Tab. It is created with `focused(false)`, so it opens without taking the keyboard from the app in use, and clicking it still works normally. It isn't an owned window, because owned windows hide when their owner minimizes, and minimizing Frost is exactly when it opens.
- **Position.** It is anchored 16 px inside a corner of the monitor's work area (bottom right by default). Every second it rechecks the monitors, so a resolution change, a moved taskbar or an unplugged monitor puts it back in a visible corner. Dragging it snaps it to the nearest corner. With *Remember position* on, that corner and monitor are saved.
- **Layouts:** Standard, Compact and Artwork. Settings › Mini player also has the on/off switch, always on top, opening when Frost is minimized, position and remember position.
