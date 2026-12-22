# Frost on iPhone: test build with a free Apple ID

GitHub builds an **unsigned** `.ipa`; you sign and install it from your Windows PC with your own
Apple ID. Your Apple ID never goes to GitHub or into this repository.

## Build
1. GitHub → Actions → **iOS test build (unsigned IPA)** → Run workflow (it also runs on every push to `main`).
2. When it finishes, download the artifact **frost-ios-unsigned** (a zip holding the `.ipa`).

## Sign and install (Windows)
1. Install **iTunes from apple.com** (not the Microsoft Store version; Sideloadly needs its drivers)
   and **Sideloadly** (sideloadly.io).
2. Connect the iPhone by USB, unlock it, tap **Trust**.
3. Open Sideloadly, drop the `.ipa` in, enter your Apple ID, Start. A separate Apple ID made for
   development is a sensible choice: Sideloadly signs with it on Apple's servers.
4. On the iPhone: Settings → General → VPN & Device Management → your Apple ID → Trust.
   On iOS 16+ also turn on Settings → Privacy & Security → **Developer Mode** (the phone restarts).

## Limits of a free Apple ID
- The app stops opening after **7 days**; sign and install it again (Sideloadly can refresh it).
- At most 3 such apps per device, and only on your own devices.

## Updates
Frost says when a new version is out and opens the download page; sign and install that file the same way, over the old
one. An iPhone app outside the App Store can't replace itself.

## State of this build
The IPA is **not signed**: it can't be installed until you sign it as above.

Checked in the iPhone simulator, by the `simulator` job of `ios-ipa.yml` (`tests/ios-selftest.js`): the app
starts and fills the screen; songs in Frost's Files folder are found and added; play, pause and seek; the next
song starts by itself, also while another app is in front; search finds songs online; a stream laid out
like YouTube's plays from Frost's own server, with the right length.

Not checked: a real iPhone or iPad, the lock screen and Control Center, headphones, Bluetooth, AirPlay, calls, a real YouTube stream on iOS (YouTube turns
GitHub's test machines away), and going on by itself after lost signal. There is no equalizer or visualizer on phones. iOS stops
Frost's page while another app is in front, so autoplay may end after the 15 songs it lines up in advance;
playlists and albums are not affected.
