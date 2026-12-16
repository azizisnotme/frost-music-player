//! Frost account commands. The account server's address is a normal setting; the session token lives
//! in the operating system's credential store (Windows Credential Manager, macOS Keychain), keyed by
//! that address, and never in Frost's database, settings or logs. Passwords pass straight through to
//! the server and are not kept.

use crate::Lib;
use frost_account::client::{check_base, Client, Error};
use frost_account::{AdminUser, Session, SessionInfo};
use serde::{Deserialize, Serialize};
use tauri::State;

const SERVER_KEY: &str = "account.server";
/// Frost's own account server. The app never shows it; `account.server` in the library state
/// overrides it (for a self-hosted or test server).
const DEFAULT_SERVER: &str = "https://frost-accounts.frostmusic.workers.dev";
const KEYRING_SERVICE: &str = "Frost Music Player account";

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
    /// signed in on this device but the server couldn't be reached to confirm it
    offline: bool,
}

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
fn load(base: &str) -> Option<Stored> {
    entry(base)
        .ok()?
        .get_password()
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}
fn save(base: &str, s: &Session) -> Result<(), String> {
    let v = serde_json::to_string(&Stored {
        token: s.token.clone(),
        username: s.username.clone(),
    })
    .map_err(|e| e.to_string())?;
    entry(base)?
        .set_password(&v)
        .map_err(|e| format!("Can't save the sign-in in the system's credential store: {e}"))
}
fn forget(base: &str) {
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
pub(crate) fn fail(base: &str, e: Error) -> String {
    if e.code() == "unauthorized" {
        forget(base);
    }
    e.to_string()
}

#[tauri::command]
pub async fn account_status(lib: State<'_, Lib>) -> Result<Status, String> {
    let base = server(&lib)?;
    let Some(st) = load(&base) else {
        return Ok(Status {
            username: None,
            admin: false,
            offline: false,
        });
    };
    let c = Client::new(&base).map_err(|e| e.to_string())?;
    match c.me(&st.token).await {
        Ok(me) => Ok(Status {
            username: Some(me.username),
            admin: me.admin,
            offline: false,
        }),
        Err(Error::Offline(_)) => Ok(Status {
            username: Some(st.username),
            admin: false,
            offline: true,
        }),
        Err(e) => {
            let _ = fail(&base, e);
            Ok(Status {
                username: None,
                admin: false,
                offline: false,
            })
        }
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
    username: String,
    password: String,
) -> Result<Created, String> {
    let c = client(&lib)?;
    let s = c
        .register(&username, &password, &device())
        .await
        .map_err(|e| e.to_string())?;
    save(c.base(), &s)?;
    Ok(Created {
        username: s.username.clone(),
        recovery_code: s.recovery_code.clone(),
    })
}

#[tauri::command]
pub async fn account_login(
    lib: State<'_, Lib>,
    username: String,
    password: String,
) -> Result<String, String> {
    let c = client(&lib)?;
    let s = c
        .login(&username, &password, &device())
        .await
        .map_err(|e| e.to_string())?;
    save(c.base(), &s)?;
    Ok(s.username)
}

#[tauri::command]
pub async fn account_recover(
    lib: State<'_, Lib>,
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
    c.sessions(&s.token).await.map_err(|e| fail(&base, e))
}

#[tauri::command]
pub async fn account_revoke(lib: State<'_, Lib>, id: i64) -> Result<(), String> {
    let (c, base, s) = signed_in(&lib)?;
    c.revoke(&s.token, id).await.map_err(|e| fail(&base, e))
}

#[tauri::command]
pub async fn account_revoke_others(lib: State<'_, Lib>) -> Result<(), String> {
    let (c, base, s) = signed_in(&lib)?;
    c.revoke_others(&s.token).await.map_err(|e| fail(&base, e))
}

#[tauri::command]
pub async fn account_admin_users(lib: State<'_, Lib>) -> Result<Vec<AdminUser>, String> {
    let (c, base, s) = signed_in(&lib)?;
    c.admin_users(&s.token).await.map_err(|e| fail(&base, e))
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
        .map_err(|e| fail(&base, e))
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
        .map_err(|e| fail(&base, e))
}

#[tauri::command]
pub async fn account_new_recovery(lib: State<'_, Lib>, password: String) -> Result<String, String> {
    let (c, base, s) = signed_in(&lib)?;
    c.new_recovery_code(&s.token, &password)
        .await
        .map(|r| r.recovery_code)
        .map_err(|e| fail(&base, e))
}

#[tauri::command]
pub async fn account_delete(lib: State<'_, Lib>, password: String) -> Result<(), String> {
    let (c, base, s) = signed_in(&lib)?;
    c.delete_account(&s.token, &password)
        .await
        .map_err(|e| fail(&base, e))?;
    forget(&base);
    Ok(())
}
