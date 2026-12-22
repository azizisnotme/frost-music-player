//! Updates (README › Releases and updates). Computers: Tauri's signed updater; the file is downloaded and
//! verified first, then installed at once or when Frost closes. Phones: GitHub's record of the latest
//! release (frost_core::update); Android's own installer then accepts only an app signed with Frost's key.

use crate::err;
use serde::Serialize;
use std::sync::{Mutex, MutexGuard, PoisonError};
use tauri::{AppHandle, Emitter, State};

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Serialize)]
pub struct Info {
    version: String,
    notes: String,
    date: String,
}

#[cfg(desktop)]
pub use desktop::*;
#[cfg(desktop)]
mod desktop {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::Manager;
    use tauri_plugin_updater::{Error, Update, UpdaterExt};

    /// Second trusted updater key. Its private half is kept offline, apart from the main key, so losing
    /// either one still leaves a key that installed copies accept (README › Releases and updates).
    const BACKUP_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDlFMDIxMzk3RUJCREI1RDcKUldUWHRiM3JseE1DbmdRbkFlYnRVc1BxM2tTV0gvNHZnd0pDLzJsdzFkenBRZmlxdENxSHREQXcK";

    #[derive(Default)]
    pub struct Pending {
        /// the release found by the last check: Install uses exactly what the user was shown
        found: Mutex<Option<Update>>,
        /// downloaded, and its signature verified
        ready: Mutex<Option<(Update, Vec<u8>)>>,
        on_quit: AtomicBool,
    }

    #[tauri::command]
    pub async fn update_check(
        app: AppHandle,
        pending: State<'_, Pending>,
    ) -> Result<Option<Info>, String> {
        let found = app.updater().map_err(err)?.check().await.map_err(err)?;
        let info = found.as_ref().map(|u| Info {
            version: u.version.clone(),
            notes: u.body.clone().unwrap_or_default(),
            date: u.date.map(|d| d.to_string()).unwrap_or_default(),
        });
        *lock(&pending.found) = found;
        Ok(info)
    }

    fn bad_signature(e: &Error) -> bool {
        matches!(e, Error::Minisign(_) | Error::SignatureUtf8(_))
    }

    async fn fetch(app: &AppHandle, up: &Update) -> tauri_plugin_updater::Result<Vec<u8>> {
        let mut got = 0usize;
        up.download(
            |n, total| {
                got += n;
                let _ = app.emit("update-progress", (got, total));
            },
            || {},
        )
        .await
    }

    /// Downloads the update with progress events and verifies its signature against the keys built into
    /// Frost (main, then backup); an unsigned or tampered file is never kept. If neither key verifies it,
    /// the error starts with "signature:" and the UI offers the release page instead, so an install is
    /// never stranded.
    #[tauri::command]
    pub async fn update_download(
        app: AppHandle,
        pending: State<'_, Pending>,
    ) -> Result<(), String> {
        let up = lock(&pending.found)
            .clone()
            .ok_or("no update is ready: check for updates again")?;
        let done = match fetch(&app, &up).await {
            Err(e) if bad_signature(&e) => {
                let alt = app
                    .updater_builder()
                    .pubkey(BACKUP_PUBKEY)
                    .build()
                    .map_err(err)?
                    .check()
                    .await
                    .map_err(err)?
                    .ok_or("the update is no longer offered")?;
                let file = fetch(&app, &alt).await.map_err(|e| {
                    if bad_signature(&e) {
                        format!("signature: {e}")
                    } else {
                        err(e)
                    }
                })?;
                (alt, file)
            }
            r => (up, r.map_err(err)?),
        };
        *lock(&pending.ready) = Some(done);
        Ok(())
    }

    /// Hands over to the installer, which replaces the app and starts it again. User data in %APPDATA%
    /// is never touched.
    #[tauri::command]
    pub fn update_install(app: AppHandle) -> Result<(), String> {
        install(&app, true)
    }

    fn install(app: &AppHandle, restart: bool) -> Result<(), String> {
        let pending = app.state::<Pending>();
        let ready = lock(&pending.ready);
        let (up, file) = ready.as_ref().ok_or("the update isn't downloaded yet")?;
        up.clone()
            .restart_after_install(restart)
            .install(file)
            .map_err(err)
    }

    /// Whether a downloaded update is installed when Frost closes.
    #[tauri::command]
    pub fn update_on_quit(pending: State<'_, Pending>, on: bool) {
        pending.on_quit.store(on, Ordering::Relaxed);
    }

    /// The main window is gone. On Windows this doesn't return when an update is installed.
    pub fn quitting(app: &AppHandle) {
        let pending = app.state::<Pending>();
        if pending.on_quit.swap(false, Ordering::Relaxed) && lock(&pending.ready).is_some() {
            if let Err(e) = install(app, false) {
                frost_core::log::line("update", &format!("not installed at closing: {e}"));
            }
        }
    }
}

#[cfg(mobile)]
pub use mobile::*;
#[cfg(mobile)]
mod mobile {
    use super::*;
    use frost_core::update::{self, Release};
    use tauri::Manager;

    #[derive(Default)]
    pub struct Pending(Mutex<Option<Release>>);

    const FILE: &str = if cfg!(target_os = "android") {
        "_android-arm64.apk"
    } else {
        "_ios-unsigned.ipa"
    };

    fn dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
        Ok(app.path().app_cache_dir().map_err(err)?.join("update"))
    }

    #[tauri::command]
    pub async fn update_check(
        app: AppHandle,
        pending: State<'_, Pending>,
    ) -> Result<Option<Info>, String> {
        let found = update::check(env!("CARGO_PKG_VERSION"), FILE)
            .await
            .map_err(err)?;
        if found.is_none() {
            // up to date: the file of the last update has done its job
            let _ = std::fs::remove_dir_all(dir(&app)?);
        }
        let info = found.as_ref().map(|r| Info {
            version: r.version.clone(),
            notes: r.notes.clone(),
            date: r.date.clone(),
        });
        *lock(&pending.0) = found;
        Ok(info)
    }

    /// The downloaded, checked app file, for the phone player's `install_update`.
    #[tauri::command]
    pub async fn update_download(
        app: AppHandle,
        pending: State<'_, Pending>,
    ) -> Result<String, String> {
        let r = lock(&pending.0)
            .clone()
            .ok_or("no update is ready: check for updates again")?;
        let dir = dir(&app)?;
        std::fs::create_dir_all(&dir).map_err(err)?;
        let to = dir.join("Frost.apk");
        update::download(&r, &to, |got, total| {
            let _ = app.emit("update-progress", (got, total));
        })
        .await
        .map_err(err)?;
        Ok(to.to_string_lossy().into_owned())
    }
}
