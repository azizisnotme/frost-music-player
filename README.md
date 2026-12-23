<div align="center">

<img src="docs/images/frost.png" alt="Frost" width="320">

### A music player for Windows, Android and iPhone

Your own files and online songs in one library, with synced lyrics, a live visualizer and playlists that follow you between devices.

[![Latest release](https://img.shields.io/github/v/release/azizisnotme/frost-music-player?label=download&color=5cc8ff&style=flat-square)](https://github.com/azizisnotme/frost-music-player/releases/latest)
[![Windows build](https://img.shields.io/github/actions/workflow/status/azizisnotme/frost-music-player/build.yml?branch=main&label=build&style=flat-square)](https://github.com/azizisnotme/frost-music-player/actions/workflows/build.yml)
![Platforms](https://img.shields.io/badge/Windows%20%C2%B7%20Android%20%C2%B7%20iPhone-1b2b4b?style=flat-square)
![Built with Rust and Tauri 2](https://img.shields.io/badge/Rust%20%2B%20Tauri%202-1b2b4b?style=flat-square)

[**Download**](#download) · [Features](#features) · [Build it yourself](#build-it-yourself) · [Docs](#docs)

<img src="docs/images/windows-home.webp" alt="Frost on Windows: the Home page with the current song" width="880">

</div>

## Download

Everything is on the [latest release](https://github.com/azizisnotme/frost-music-player/releases/latest).

| | File | Good to know |
|---|---|---|
| **Windows 10 and 11** | `…_x64.msi` | Installs for your user only, no admin prompt. Updates itself. |
| **Android 7+** (arm64) | `…_android-arm64.apk` | Allow *Install unknown apps* once. Updates itself. [Guide](docs/ANDROID-TEST-BUILD.md) |
| **iPhone and iPad** | `…_ios-unsigned.ipa` | Unsigned: you sign it with your own Apple ID, and with a free one again every 7 days. [Guide](docs/IOS-TEST-BUILD.md) |

## Features

- **One library.** Your music folders, streamed songs and openly licensed downloads side by side, with playlists, likes and search across all of it.
- **Lyrics.** Word by word where the timing exists, line by line otherwise, or your own pasted text or `.lrc` file.
- **Bring your playlists.** Paste a Deezer, YouTube, SoundCloud or Bandcamp link, or import files from Spotify, Apple Music and others. You see every match before anything is added.
- **Autoplay that fits.** After a song you picked, Frost goes on with similar ones: same genre first, no repeats.
- **An optional account.** A username and a password, no email. Playlists, likes and your look sync between your devices; music files never leave them.
- **Colours from the cover.** The whole app takes on the colours of the song that's playing, in dark or light.
- **On Windows:** a visualizer in seven styles, a ten-band equalizer and other sound effects, and a floating mini player.
- **On phones:** plays with the screen off, with lock-screen, notification and headset controls.

<div align="center">
<img src="docs/images/phone-home.webp" alt="Home on a phone" width="230"> &nbsp;
<img src="docs/images/phone-playlist.webp" alt="A playlist on a phone" width="230"> &nbsp;
<img src="docs/images/phone-player.webp" alt="The full-screen player on a phone" width="230">
</div>

<details>
<summary><b>More pictures</b></summary>
<br>
<img src="docs/images/windows-playlist.webp" alt="A playlist on Windows" width="880">
<img src="docs/images/windows-light.webp" alt="The light theme" width="880">
</details>

<sub>Pictured: music by Kevin MacLeod (incompetech.com), with placeholder covers.</sub>

### What differs on phones

No equalizer, visualizer, mini player, playlist export or watched folders; *Find my music* reads the device's music instead. The phone versions were tested on an Android emulator and in the iPhone simulator, not yet on real phones.

## Where the music comes from

Your own files, YouTube through [yt-dlp](https://github.com/yt-dlp/yt-dlp), and Creative Commons or public-domain items from the Internet Archive. Streamed songs are never saved as downloads: *Make available offline* looks for an openly licensed copy of the same recording instead. Deezer and Apple provide charts, genres and covers only.

## Build it yourself

You need Rust (stable), Visual Studio Build Tools with C++, and Node 18 or newer. There is no npm step.

```
git clone https://github.com/azizisnotme/frost-music-player
cd frost-music-player
node dev.mjs doctor      # what's missing on this computer, and how to get it
node dev.mjs run         # start Frost with its own empty library
node dev.mjs check       # formatting, lints and all tests
```

## Docs

| | |
|---|---|
| [How Frost works](docs/HOW-IT-WORKS.md) | Autoplay, song matching, import, offline, sound, lyrics |
| [Developing](docs/DEVELOPMENT.md) | Code layout, every developer command, builds |
| [Releasing](docs/RELEASING.md) | Publishing a version, update signing, lost keys |
| [Architecture](docs/CROSS-PLATFORM-ARCHITECTURE.md) | Phones, accounts, sync and the login server |

Found a bug or missing something? [Open an issue](https://github.com/azizisnotme/frost-music-player/issues/new/choose).
