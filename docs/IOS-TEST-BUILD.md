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

## What works in this build
This is the desktop interface packaged for iPhone, to prove the build and signing path. It is not the
phone version yet (Phase 5): music stops when the screen locks, there are no lock-screen controls,
the layout is the desktop one, and YouTube streaming can't run on iOS. Updating in-app, the
floating player and window controls are left out on phones.
