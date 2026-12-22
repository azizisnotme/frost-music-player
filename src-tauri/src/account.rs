//! Frost account commands. The account server's address is a normal setting; the session token lives
//! in the operating system's credential store (Windows Credential Manager, macOS Keychain), keyed by
//! that address, and never in Frost's database, settings or logs. Passwords pass straight through to
//! the server and are not kept.

use crate::sync::SyncState;
use crate::Lib;
use frost_account::client::{check_base, Client, Error};
use frost_account::{AdminUser, Session, SessionInfo};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::State;

const SERVER_KEY: &str = "account.server";
/// Frost's own account server. The app never shows it; `account.server` in the library state
/// overrides it (for a self-hosted or test server).
const DEFAULT_SERVER: &str = "https://frost-accounts.frostmusic.workers.dev";
/// A debug build keeps its own sign-in, so trying things out never touches (or syncs) a real account.
const KEYRING_SERVICE: &str = if cfg!(debug_assertions) {
    "Frost Music Player account (dev)"
} else {
    "Frost Music Player account"
};

#[derive(Serialize, Deserialize)]
pub(crate) struct Stored {
    pub(crate) token: String,
    pub(crate) username: String,
}

#[derive(Serialize)]
pub struct Status {
    username: Option<String>,
    /// may manage other accounts (shows the Admin section)
    admin: bool,
    /// signed in on this device, but the server hasn't confirmed it (not asked yet, or no answer)
    offline: bool,
    /// the server ended this sign-in; the name is kept so signing in again starts filled in
    expired: Option<String>,
}

/// Who was signed in here when the server ended the session.
const EXPIRED_KEY: &str = "account.expired";

#[derive(Serialize)]
pub struct Created {
    username: String,
    recovery_code: Option<String>,
}

fn device() -> String {
    let os = if cfg!(windows) {
        "Windows"
    } else if cfg!(target_os = "macos") {
        "Mac"
    } else if cfg!(target_os = "ios") {
        "iPhone"
    } else if cfg!(target_os = "android") {
        "Android"
    } else {
        "Linux"
    };
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    let host: String = host.chars().filter(|c| !c.is_control()).take(40).collect();
    if host.is_empty() {
        os.into()
    } else {
        format!("{os} · {host}")
    }
}

fn server(lib: &Lib) -> Result<String, String> {
    Ok(lib
        .state_get(SERVER_KEY)
        .map_err(|e| e.to_string())?
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_SERVER.into()))
}
fn client(lib: &Lib) -> Result<Client, String> {
    Client::new(&server(lib)?).map_err(|e| e.to_string())
}
fn entry(base: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, base)
        .map_err(|e| format!("Can't open the system's credential store: {e}"))
}

/// The app's private data folder, set at startup.
static DATA_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
pub(crate) fn init(data_dir: &std::path::Path) {
    let _ = DATA_DIR.set(data_dir.to_path_buf());
}

/// keyring has no Android store, so Android keeps sign-ins in a file in the app's private folder,
/// which the app sandbox keeps from every other app. Windows, Mac and iPhone use the system store.
const IN_FILE: bool = cfg!(target_os = "android");
const SIGN_IN_FILE: &str = "account-sign-in.json";

fn file_all(dir: &std::path::Path) -> std::collections::BTreeMap<String, Stored> {
    std::fs::read(dir.join(SIGN_IN_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}
fn file_put(dir: &std::path::Path, base: &str, s: Option<Stored>) -> Result<(), String> {
    let mut all = file_all(dir);
    match s {
        Some(s) => all.insert(base.to_string(), s),
        None => all.remove(base),
    };
    let tmp = dir.join(format!("{SIGN_IN_FILE}.tmp"));
    std::fs::write(&tmp, serde_json::to_vec(&all).map_err(|e| e.to_string())?)
        .and_then(|_| std::fs::rename(&tmp, dir.join(SIGN_IN_FILE)))
        .map_err(|e| format!("Can't save the sign-in: {e}"))
}
fn data_dir() -> Result<&'static std::path::PathBuf, String> {
    DATA_DIR
        .get()
        .ok_or_else(|| "Frost's data folder isn't ready".to_string())
}

fn load(base: &str) -> Option<Stored> {
    if IN_FILE {
        return file_all(data_dir().ok()?).remove(base);
    }
    entry(base)
        .ok()?
        .get_password()
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}
fn save(base: &str, s: &Session) -> Result<(), String> {
    let st = Stored {
        token: s.token.clone(),
        username: s.username.clone(),
    };
    if IN_FILE {
        return file_put(data_dir()?, base, Some(st));
    }
    let v = serde_json::to_string(&st).map_err(|e| e.to_string())?;
    entry(base)?
        .set_password(&v)
        .map_err(|e| format!("Can't save the sign-in in the system's credential store: {e}"))
}
fn forget(base: &str) {
    if IN_FILE {
        if let Ok(d) = data_dir() {
            let _ = file_put(d, base, None);
        }
        return;
    }
    if let Ok(e) = entry(base) {
        let _ = e.delete_credential();
    }
}
/// The stored session for the current server, or the "signed out" message.
pub(crate) fn signed_in(lib: &Lib) -> Result<(Client, String, Stored), String> {
    let c = client(lib)?;
    let base = c.base().to_string();
    let s = load(&base).ok_or("You're signed out. Sign in again.")?;
    Ok((c, base, s))
}
/// A server answer that means the session is over also clears it on this device.
pub(crate) fn fail(lib: &Lib, base: &str, e: Error) -> String {
    if e.ends_session() {
        if let Some(s) = load(base) {
            let _ = lib.state_set(EXPIRED_KEY, &s.username);
        }
        forget(base);
    }
    e.to_string()
}
fn signed_out(lib: &Lib) -> Status {
    Status {
        username: None,
        admin: false,
        offline: false,
        expired: lib
            .state_get(EXPIRED_KEY)
            .ok()
            .flatten()
            .filter(|s| !s.is_empty()),
    }
}

/// `local`: answer from this device only, at once. Otherwise the server is asked to confirm; no
/// answer from it never signs anyone out.
#[tauri::command]
pub async fn account_status(lib: State<'_, Lib>, local: Option<bool>) -> Result<Status, String> {
    let base = server(&lib)?;
    let Some(st) = load(&base) else {
        return Ok(signed_out(&lib));
    };
    let unconfirmed = |username: String| Status {
        username: Some(username),
        admin: false,
        offline: true,
        expired: None,
    };
    if local.unwrap_or(false) {
        return Ok(unconfirmed(st.username));
    }
    let c = Client::new(&base).map_err(|e| e.to_string())?;
    match c.me(&st.token).await {
        Ok(me) => Ok(Status {
            username: Some(me.username),
            admin: me.admin,
            offline: false,
            expired: None,
        }),
        Err(e) if e.ends_session() => {
            let _ = fail(&lib, &base, e);
            Ok(signed_out(&lib))
        }
        Err(_) => Ok(unconfirmed(st.username)),
    }
}

#[tauri::command]
pub async fn account_set_server(lib: State<'_, Lib>, url: String) -> Result<String, String> {
    let base = if url.trim().is_empty() {
        String::new()
    } else {
        check_base(&url).map_err(|e| e.to_string())?
    };
    lib.state_set(SERVER_KEY, &base)
        .map_err(|e| e.to_string())?;
    Ok(base)
}

#[tauri::command]
pub async fn account_register(
    lib: State<'_, Lib>,
    sync: State<'_, Arc<SyncState>>,
    username: String,
    password: String,
) -> Result<Created, String> {
    let c = client(&lib)?;
    let s = c
        .register(&username, &password, &device())
        .await
        .map_err(|e| e.to_string())?;
    save(c.base(), &s)?;
    let _ = lib.state_set(EXPIRED_KEY, "");
    sync.signed_in();
    Ok(Created {
        username: s.username.clone(),
        recovery_code: s.recovery_code.clone(),
    })
}

#[tauri::command]
pub async fn account_login(
    lib: State<'_, Lib>,
    sync: State<'_, Arc<SyncState>>,
    username: String,
    password: String,
) -> Result<String, String> {
    let c = client(&lib)?;
    let s = c
        .login(&username, &password, &device())
        .await
        .map_err(|e| e.to_string())?;
    save(c.base(), &s)?;
    let _ = lib.state_set(EXPIRED_KEY, "");
    sync.signed_in();
    Ok(s.username)
}

#[tauri::command]
pub async fn account_recover(
    lib: State<'_, Lib>,
    sync: State<'_, Arc<SyncState>>,
    username: String,
    code: String,
    password: String,
) -> Result<Created, String> {
    let c = client(&lib)?;
    let s = c
        .recover(&username, &code, &password, &device())
        .await
        .map_err(|e| e.to_string())?;
    save(c.base(), &s)?;
    let _ = lib.state_set(EXPIRED_KEY, "");
    sync.signed_in();
    Ok(Created {
        username: s.username.clone(),
        recovery_code: s.recovery_code.clone(),
    })
}

/// Always signs out on this device, even when the server can't be reached.
#[tauri::command]
pub async fn account_logout(lib: State<'_, Lib>) -> Result<bool, String> {
    let Ok((c, base, s)) = signed_in(&lib) else {
        return Ok(true);
    };
    let r = c.logout(&s.token).await;
    forget(&base);
    Ok(!matches!(r, Err(Error::Offline(_))))
}

#[tauri::command]
pub async fn account_sessions(lib: State<'_, Lib>) -> Result<Vec<SessionInfo>, String> {
    let (c, base, s) = signed_in(&lib)?;
    c.sessions(&s.token).await.map_err(|e| fail(&lib, &base, e))
}

#[tauri::command]
pub async fn account_revoke(lib: State<'_, Lib>, id: i64) -> Result<(), String> {
    let (c, base, s) = signed_in(&lib)?;
    c.revoke(&s.token, id)
        .await
        .map_err(|e| fail(&lib, &base, e))
}

#[tauri::command]
pub async fn account_revoke_others(lib: State<'_, Lib>) -> Result<(), String> {
    let (c, base, s) = signed_in(&lib)?;
    c.revoke_others(&s.token)
        .await
        .map_err(|e| fail(&lib, &base, e))
}

#[tauri::command]
pub async fn account_admin_users(lib: State<'_, Lib>) -> Result<Vec<AdminUser>, String> {
    let (c, base, s) = signed_in(&lib)?;
    c.admin_users(&s.token)
        .await
        .map_err(|e| fail(&lib, &base, e))
}

#[tauri::command]
pub async fn account_admin_act(
    lib: State<'_, Lib>,
    username: String,
    action: String,
) -> Result<(), String> {
    let (c, base, s) = signed_in(&lib)?;
    c.admin_act(&s.token, &username, &action)
        .await
        .map_err(|e| fail(&lib, &base, e))
}

#[tauri::command]
pub async fn account_change_password(
    lib: State<'_, Lib>,
    current: String,
    password: String,
) -> Result<(), String> {
    let (c, base, s) = signed_in(&lib)?;
    c.change_password(&s.token, &current, &password)
        .await
        .map_err(|e| fail(&lib, &base, e))
}

#[tauri::command]
pub async fn account_new_recovery(lib: State<'_, Lib>, password: String) -> Result<String, String> {
    let (c, base, s) = signed_in(&lib)?;
    c.new_recovery_code(&s.token, &password)
        .await
        .map(|r| r.recovery_code)
        .map_err(|e| fail(&lib, &base, e))
}

#[tauri::command]
pub async fn account_delete(lib: State<'_, Lib>, password: String) -> Result<(), String> {
    let (c, base, s) = signed_in(&lib)?;
    c.delete_account(&s.token, &password)
        .await
        .map_err(|e| fail(&lib, &base, e))?;
    forget(&base);
    Ok(())
}

#[cfg(test)]
mod sign_in_file_tests {
    use super::*;

    #[test]
    fn the_file_keeps_one_sign_in_per_server_and_forgets_it() {
        let dir = std::env::temp_dir().join(format!("frost-signin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let st = |t: &str| Stored {
            token: t.into(),
            username: "joe".into(),
        };
        file_put(&dir, "https://a", Some(st("fst_1"))).unwrap();
        file_put(&dir, "https://b", Some(st("fst_2"))).unwrap();
        file_put(&dir, "https://a", Some(st("fst_3"))).unwrap();
        let all = file_all(&dir);
        assert_eq!(all.len(), 2);
        assert_eq!(all["https://a"].token, "fst_3");
        file_put(&dir, "https://a", None).unwrap();
        assert!(!file_all(&dir).contains_key("https://a"));
        assert_eq!(file_all(&dir)["https://b"].token, "fst_2");
        // a damaged file reads as signed out instead of failing
        std::fs::write(dir.join(SIGN_IN_FILE), b"{not json").unwrap();
        assert!(file_all(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
