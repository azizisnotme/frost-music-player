# Frost on Android: test build

GitHub builds an arm64 APK (almost every Android phone from the last eight years) and signs it with a
throwaway key. No Google account or Play Console is involved.

## Build
1. GitHub → Actions → **Android test build (APK)** → Run workflow (it also runs on every push to `main`).
2. When it finishes, download the artifact **frost-android-test** (a zip holding the `.apk`).

## Install
1. Copy the `.apk` to the phone (USB, cloud drive, or a message to yourself) and open it.
2. Allow **Install unknown apps** for the app you opened it with when Android asks.
3. Play Protect may warn about an unknown developer: More details → Install anyway.

Each build is signed with a new throwaway key, so to install a newer test build, uninstall the old
one first (this clears the app's data on the phone). A permanent signing key, kept as a GitHub secret,
removes that step; it is needed anyway before publishing.

## What works in this build
This is the desktop interface packaged for Android, to prove the build path. It is not the phone
version yet (Phase 4): the layout is the desktop one, music may stop when the screen is off or the
app is in the background (no media notification yet), sign-in doesn't survive closing the app (no
Android credential store yet), and YouTube streaming can't run on Android. In-app updates, the
floating player and window controls are left out on phones.
