# Frost on Android

The release APK is on the [releases page](https://github.com/azizisnotme/frost-music-player/releases/latest): arm64
(almost every phone from the last eight years), signed with Frost's own key. No Google account is involved.

## Install
1. Open the `.apk` on the phone.
2. Allow **Install unknown apps** for the app you opened it with when Android asks.
3. Play Protect may warn about an unknown developer: More details → Install anyway.

From 2.14 on Frost updates itself while you're not using it and nothing plays (Settings › Update automatically). The
first time, Android asks you to allow Frost to install apps; before Android 12 it asks for every update. From 2.13, open
the newer APK once by hand. Your library stays either way. Builds from before 2.13, and the
**frost-android-test** artifact that Actions makes on every push, have throwaway keys: uninstall those
first (this clears the app's data on the phone).

## Build and sign a release
`node dev.mjs build android` builds and signs it, with the key `~/.tauri/frost-android.jks` and the password in
`frost-android.password` beside it. **Back both up**: without them no later APK can update an installed one.

## Tested
On an Android 15 emulator, not on a real phone.

2.14.0, a debug build with a test update server: the update installs by itself when Frost is idle in the background and
by its *Install* button; not while music plays; a file signed with another key is refused; a cancelled or lost question
from Android can be answered again.

2.13.0, the signed release APK: install, start, the music
permission, *Find my music*, playback, the next song with the screen off, media keys. A debug build of the same
code: sign-up, sign-in, sign-out, wrong password, a session ended by the server, a server that answers with
errors; starting offline, dismissing the notice, reconnecting; streaming, search and lyrics; adding your own lyrics; a stream that waits for lost signal with the
screen off and goes on by itself; autoplay finding songs after more than six minutes with the screen off; an incoming call;
rotation, tablet size, light theme, the Back button; removing the app from recents; the page reloading while
music plays; queue edits, repeat, sleep at the end of the song.

Not tested: a real phone, Bluetooth hardware, Android 7 to 14 (the update question of Android 11 and older included), battery use over hours.

## Known limits
- No equalizer, visualizer, playlist export, folder watching or floating player.
- The sign-in token is in the app's private storage, left out of backups, but not encrypted with the Keystore.
- Streaming depends on YouTube's current behaviour and can need an app update when that changes.
