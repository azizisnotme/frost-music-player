//! The client the apps use. It talks HTTPS only (plain HTTP is allowed for 127.0.0.1/localhost, which is
//! how the tests and a local development server run), sends the session token as a Bearer header and
//! never logs a request body.

use crate::*;
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;

#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    /// the server answered with a reason; `error` is the stable code ("taken", "credentials"…)
    Api {
        status: u16,
        error: String,
        message: String,
    },
    /// no answer: offline, DNS, TLS, timeout
    Offline(String),
    /// the address isn't allowed (not HTTPS)
    Config(String),
}
impl Error {
    pub fn code(&self) -> &str {
        match self {
            Error::Api { error, .. } => error,
            Error::Offline(_) => "offline",
            Error::Config(_) => "config",
        }
    }
}
impl Error {
    /// The server refused this session. Anything else (no answer, a server fault, rate limiting, a
    /// Wi-Fi sign-in page answering in its place) says nothing about whether the session is valid.
    pub fn ends_session(&self) -> bool {
        matches!(self, Error::Api { status: 401, error, .. } if error == "unauthorized")
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Api { message, .. } => f.write_str(message),
            Error::Offline(_) => f.write_str(
                "Can't reach the Frost account server. Check your connection and try again.",
            ),
            Error::Config(m) => f.write_str(m),
        }
    }
}
impl std::error::Error for Error {}

/// Whether an account server address is acceptable: HTTPS, or HTTP on this computer only.
pub fn check_base(base: &str) -> Result<String, Error> {
    let b = base.trim().trim_end_matches('/');
    let local = ["http://127.0.0.1", "http://localhost", "http://[::1]"]
        .iter()
        .any(|p| {
            b == *p
                || b.strip_prefix(p)
                    .is_some_and(|r| r.starts_with(':') || r.starts_with('/'))
        });
    if b.starts_with("https://") && b.len() > 8 || local {
        Ok(b.to_string())
    } else {
        Err(Error::Config(
            "The account server address must start with https://".into(),
        ))
    }
}

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    base: String,
}

impl Client {
    pub fn new(base: &str) -> Result<Client, Error> {
        let base = check_base(base)?;
        let http = reqwest::Client::builder()
            .user_agent(concat!("Frost/", env!("CARGO_PKG_VERSION")))
            // no connection fails quickly; a slow answer still gets its time
            .connect_timeout(std::time::Duration::from_secs(8))
            .timeout(std::time::Duration::from_secs(20))
            .https_only(base.starts_with("https://"))
            .build()
            .map_err(|e| Error::Config(e.to_string()))?;
        Ok(Client { http, base })
    }
    pub fn base(&self) -> &str {
        &self.base
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> Result<Option<T>, Error> {
        let mut rq = self.http.request(method, format!("{}{path}", self.base));
        if let Some(t) = token {
            rq = rq.bearer_auth(t);
        }
        if let Some(b) = body {
            rq = rq.json(&b);
        }
        let r = rq
            .send()
            .await
            .map_err(|e| Error::Offline(e.without_url().to_string()))?;
        let status = r.status();
        if status == StatusCode::NO_CONTENT {
            return Ok(None);
        }
        if status.is_success() {
            return r
                .json::<T>()
                .await
                .map(Some)
                .map_err(|e| Error::Offline(e.without_url().to_string()));
        }
        let e: ApiError = r.json().await.unwrap_or(ApiError {
            error: "http".into(),
            message: format!("The account server answered {status}."),
        });
        Err(Error::Api {
            status: status.as_u16(),
            error: e.error,
            message: e.message,
        })
    }
    async fn some<T: DeserializeOwned>(
        &self,
        m: Method,
        p: &str,
        t: Option<&str>,
        b: Option<serde_json::Value>,
    ) -> Result<T, Error> {
        self.call::<T>(m, p, t, b)
            .await?
            .ok_or_else(|| Error::Offline("empty answer".into()))
    }
    async fn none(
        &self,
        m: Method,
        p: &str,
        t: &str,
        b: Option<serde_json::Value>,
    ) -> Result<(), Error> {
        self.call::<serde_json::Value>(m, p, Some(t), b)
            .await
            .map(|_| ())
    }

    /// Checks the rules locally first so people see the reason without a round trip.
    pub async fn register(
        &self,
        username: &str,
        password: &str,
        device: &str,
    ) -> Result<Session, Error> {
        let local = |m: String| Error::Api {
            status: 400,
            error: "invalid".into(),
            message: m,
        };
        check_username(username).map_err(local)?;
        check_password(password, username).map_err(local)?;
        let body = serde_json::to_value(Credentials {
            username: username.trim().into(),
            password: password.into(),
            device: device.into(),
        })
        .unwrap_or_default();
        self.some(Method::POST, "/v1/register", None, Some(body))
            .await
    }
    pub async fn login(
        &self,
        username: &str,
        password: &str,
        device: &str,
    ) -> Result<Session, Error> {
        let body = serde_json::to_value(Credentials {
            username: username.trim().into(),
            password: password.into(),
            device: device.into(),
        })
        .unwrap_or_default();
        self.some(Method::POST, "/v1/login", None, Some(body)).await
    }
    pub async fn recover(
        &self,
        username: &str,
        code: &str,
        new_password: &str,
        device: &str,
    ) -> Result<Session, Error> {
        let body = serde_json::to_value(Recover {
            username: username.trim().into(),
            recovery_code: code.into(),
            new_password: new_password.into(),
            device: device.into(),
        })
        .unwrap_or_default();
        self.some(Method::POST, "/v1/recover", None, Some(body))
            .await
    }
    pub async fn logout(&self, token: &str) -> Result<(), Error> {
        self.none(Method::POST, "/v1/logout", token, None).await
    }
    pub async fn me(&self, token: &str) -> Result<Me, Error> {
        self.some(Method::GET, "/v1/me", Some(token), None).await
    }
    pub async fn sessions(&self, token: &str) -> Result<Vec<SessionInfo>, Error> {
        self.some(Method::GET, "/v1/sessions", Some(token), None)
            .await
    }
    pub async fn revoke(&self, token: &str, id: i64) -> Result<(), Error> {
        self.none(Method::DELETE, &format!("/v1/sessions/{id}"), token, None)
            .await
    }
    pub async fn revoke_others(&self, token: &str) -> Result<(), Error> {
        self.none(Method::POST, "/v1/sessions/revoke-others", token, None)
            .await
    }
    pub async fn change_password(
        &self,
        token: &str,
        current: &str,
        new: &str,
    ) -> Result<(), Error> {
        let body = serde_json::to_value(ChangePassword {
            current: current.into(),
            new: new.into(),
        })
        .unwrap_or_default();
        self.none(Method::POST, "/v1/password", token, Some(body))
            .await
    }
    pub async fn new_recovery_code(
        &self,
        token: &str,
        password: &str,
    ) -> Result<RecoveryCode, Error> {
        let body = serde_json::to_value(Confirm {
            password: password.into(),
        })
        .unwrap_or_default();
        self.some(Method::POST, "/v1/recovery-code", Some(token), Some(body))
            .await
    }
    pub async fn delete_account(&self, token: &str, password: &str) -> Result<(), Error> {
        let body = serde_json::to_value(Confirm {
            password: password.into(),
        })
        .unwrap_or_default();
        self.none(Method::DELETE, "/v1/account", token, Some(body))
            .await
    }

    pub async fn admin_users(&self, token: &str) -> Result<Vec<AdminUser>, Error> {
        self.some(Method::GET, "/v1/admin/users", Some(token), None)
            .await
    }
    /// `action`: lock, unlock, sign_out or delete.
    pub async fn admin_act(&self, token: &str, username: &str, action: &str) -> Result<(), Error> {
        let body = serde_json::to_value(AdminAction {
            action: action.into(),
        })
        .unwrap_or_default();
        // usernames are only letters, digits, _ . and -, so they go in the path as they are
        check_username(username).map_err(|m| Error::Api {
            status: 400,
            error: "invalid".into(),
            message: m,
        })?;
        let path = format!("/v1/admin/users/{username}");
        self.none(Method::POST, &path, token, Some(body)).await
    }

    /// Records changed after revision `since` (one page; see `Pull::more`).
    pub async fn pull(&self, token: &str, since: i64) -> Result<crate::sync::Pull, Error> {
        self.some(
            Method::GET,
            &format!("/v1/sync?since={since}"),
            Some(token),
            None,
        )
        .await
    }
    pub async fn push(
        &self,
        token: &str,
        changes: Vec<crate::sync::Change>,
    ) -> Result<Vec<crate::sync::Outcome>, Error> {
        let body = serde_json::to_value(crate::sync::Push { changes }).unwrap_or_default();
        self.some::<crate::sync::PushResult>(Method::POST, "/v1/sync", Some(token), Some(body))
            .await
            .map(|r| r.results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_refusal_from_the_server_ends_a_session() {
        let api = |status, error: &str| Error::Api {
            status,
            error: error.into(),
            message: String::new(),
        };
        assert!(api(401, "unauthorized").ends_session());
        assert!(!api(401, "http").ends_session()); // a proxy or Wi-Fi sign-in page
        assert!(!api(503, "http").ends_session());
        assert!(!api(429, "rate").ends_session());
        assert!(!Error::Offline("timeout".into()).ends_session());
    }

    #[test]
    fn only_https_or_this_computer() {
        assert_eq!(
            check_base("https://accounts.example.org/").unwrap(),
            "https://accounts.example.org"
        );
        assert!(check_base("http://127.0.0.1:8080").is_ok());
        assert!(check_base("http://localhost").is_ok());
        assert!(check_base("http://example.org").is_err());
        assert!(check_base("http://127.0.0.1.evil.org").is_err());
        assert!(check_base("http://localhost.evil.org").is_err());
        assert!(check_base("ftp://x").is_err());
        assert!(check_base("https://").is_err());
    }
}
