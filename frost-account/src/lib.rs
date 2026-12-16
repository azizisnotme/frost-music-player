//! Frost accounts: a username and a password, nothing else.
//!
//! This crate holds what the apps and the server share (the wire types and the input rules), the
//! client the apps use (`client` feature) and the account server (`server` feature). The server is
//! the only place a rule is enforced; the client checks the same rules early so people get the
//! message before a round trip.

use serde::{Deserialize, Serialize};

#[cfg(feature = "client")]
pub mod client;
#[cfg(feature = "server")]
pub mod server;
pub mod sync;

pub const USERNAME_MIN: usize = 3;
pub const USERNAME_MAX: usize = 32;
pub const PASSWORD_MIN: usize = 8;
pub const PASSWORD_MAX: usize = 128;
pub const DEVICE_MAX: usize = 64;

/// Names nobody may register: they would look like Frost speaking.
const RESERVED: [&str; 12] = [
    "admin",
    "administrator",
    "root",
    "frost",
    "frostmusic",
    "support",
    "help",
    "system",
    "moderator",
    "staff",
    "official",
    "security",
];

/// Passwords that are guessed first. Not exhaustive: length does most of the work.
const COMMON: [&str; 24] = [
    "password",
    "password1",
    "password123",
    "12345678",
    "123456789",
    "1234567890",
    "qwertyuiop",
    "qwerty123",
    "11111111",
    "00000000",
    "abc12345",
    "iloveyou",
    "letmein1",
    "welcome1",
    "football",
    "baseball",
    "sunshine",
    "princess",
    "superman",
    "trustno1",
    "passw0rd",
    "starwars",
    "whatever",
    "frostmusic",
];

/// The form a username is compared in: two names that differ only by case are the same name.
pub fn username_key(name: &str) -> String {
    name.trim().to_ascii_lowercase()
}

/// Letters, digits, `_`, `.` and `-`, starting and ending with a letter or digit. ASCII only, so
/// two names can't look the same while being different (Cyrillic "а" vs Latin "a").
pub fn check_username(name: &str) -> Result<(), String> {
    let n = name.trim();
    let len = n.chars().count();
    if !(USERNAME_MIN..=USERNAME_MAX).contains(&len) {
        return Err(format!(
            "A username is {USERNAME_MIN} to {USERNAME_MAX} characters long."
        ));
    }
    if !n
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
    {
        return Err("A username can use letters, digits, _ . and - only.".into());
    }
    let ends = |b: Option<u8>| b.is_some_and(|b| b.is_ascii_alphanumeric());
    if !ends(n.bytes().next()) || !ends(n.bytes().last()) {
        return Err("A username starts and ends with a letter or a digit.".into());
    }
    if RESERVED.contains(&username_key(n).as_str()) {
        return Err("That username is reserved. Choose another.".into());
    }
    Ok(())
}

/// Length rules plus a short list of the most guessed passwords (NIST SP 800-63B style: no forced
/// symbol rules, a sensible minimum, nothing that is the username).
pub fn check_password(password: &str, username: &str) -> Result<(), String> {
    let len = password.chars().count();
    if len < PASSWORD_MIN {
        return Err(format!("Use at least {PASSWORD_MIN} characters."));
    }
    if len > PASSWORD_MAX {
        return Err(format!("Use at most {PASSWORD_MAX} characters."));
    }
    let low = password.to_lowercase();
    if COMMON.contains(&low.as_str()) || low.chars().all(|c| c == low.chars().next().unwrap()) {
        return Err("That password is too easy to guess.".into());
    }
    if !username.trim().is_empty() && low == username_key(username) {
        return Err("Your password can't be your username.".into());
    }
    Ok(())
}

/// A recovery code as typed: case, spaces and dashes don't matter, and the letters people mix up
/// with digits (O, I, L) read as those digits (Crockford base32).
pub fn normalize_recovery(code: &str) -> String {
    code.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        })
        .collect()
}

// ------------------------------------------------------------------ wire types

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub username: String,
    pub password: String,
    /// shown in the list of signed-in devices, e.g. "Windows · DESKTOP-1"
    #[serde(default)]
    pub device: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Recover {
    pub username: String,
    pub recovery_code: String,
    pub new_password: String,
    #[serde(default)]
    pub device: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangePassword {
    pub current: String,
    pub new: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Confirm {
    pub password: String,
}

/// A new session. `recovery_code` is only present when one was just made (registration, recovery,
/// or a new code): it is shown once and never again.
#[derive(Clone, Serialize, Deserialize)]
pub struct Session {
    pub token: String,
    pub username: String,
    /// unix seconds
    pub expires: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_code: Option<String>,
}
impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session")
            .field("username", &self.username)
            .field("expires", &self.expires)
            .field("token", &"<redacted>")
            .field(
                "recovery_code",
                &self.recovery_code.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Me {
    pub username: String,
    pub created: i64,
    /// older servers don't send it
    #[serde(default)]
    pub admin: bool,
}

/// One account as an admin sees it: no secrets, no synced data, only counts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AdminUser {
    pub username: String,
    pub created: i64,
    pub admin: bool,
    pub locked: bool,
    /// the newest sign-in's last activity; None when it has no sign-ins left
    pub last_seen: Option<i64>,
    pub devices: i64,
    pub synced: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminAction {
    /// lock, unlock, sign_out or delete
    pub action: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SessionInfo {
    pub id: i64,
    pub device: String,
    pub created: i64,
    pub last_seen: i64,
    pub expires: i64,
    pub current: bool,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct RecoveryCode {
    pub recovery_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ApiError {
    /// stable code for programs: "taken", "invalid", "credentials", "rate_limited", "unauthorized"…
    pub error: String,
    /// a sentence for people
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usernames() {
        for ok in [
            "olivia",
            "Frost_Fan",
            "a.b-c",
            "x9z",
            "abcdefghijklmnopqrstuvwxyz012345",
        ] {
            assert!(check_username(ok).is_ok(), "{ok}");
        }
        for bad in [
            "ab",
            "abcdefghijklmnopqrstuvwxyz0123456",
            "_lead",
            "trail-",
            "two words",
            "émile",
            "аdmin",
            "Admin",
            "FROST",
            "",
        ] {
            assert!(check_username(bad).is_err(), "{bad}");
        }
        assert_eq!(username_key("  OliVia "), "olivia");
    }

    #[test]
    fn passwords() {
        assert!(check_password("correct horse battery", "olivia").is_ok());
        assert!(check_password("short", "olivia").is_err());
        assert!(check_password("Password123", "olivia").is_err());
        assert!(check_password("aaaaaaaaaa", "olivia").is_err());
        assert!(check_password("OliviaFrost", "oliviafrost").is_err());
        assert!(check_password(&"x".repeat(129), "o").is_err());
        assert!(check_password("ünïcødé pässwörd", "o").is_ok());
    }

    #[test]
    fn recovery_codes_read_forgivingly() {
        assert_eq!(normalize_recovery("abcd0-oil1z ef"), "ABCD00111ZEF");
    }

    #[test]
    fn secrets_are_not_printed() {
        let s = Session {
            token: "fst_secret".into(),
            username: "u".into(),
            expires: 0,
            recovery_code: Some("RECOVERYSECRET".into()),
        };
        let d = format!("{s:?}");
        assert!(!d.contains("secret") && !d.contains("RECOVERYSECRET"));
    }
}
