# Releases and updates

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
