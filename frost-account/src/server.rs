//! The account server. Plain HTTP on a local address, meant to sit behind a TLS reverse proxy
//! (Caddy, nginx): it never needs a certificate or a secret of its own.
//!
//! Security model, in short:
//! - passwords and recovery codes are stored only as Argon2id hashes (PHC strings with their own
//!   random salt), with the parameters OWASP recommends (19 MiB, 2 passes, 1 lane);
//! - a session is a random 256-bit token the client keeps; the server stores only its SHA-256, so a
//!   copy of the database can't be used to sign in;
//! - usernames are unique by a database UNIQUE index on their lowercase form, so two registrations
//!   racing for one name can't both win;
//! - login answers the same for "no such user" and "wrong password" and does the same work for both;
//! - attempts are rate limited per address and per username;
//! - nothing that carries a secret (bodies, headers) is ever logged;
//! - admin is a flag only the server's owner can set, from the command line (`--make-admin`); no
//!   request can grant it. Admins see usernames, dates and counts, never passwords or synced data.

use crate::*;
use argon2::password_hash::{
    rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString,
};
use argon2::{Algorithm, Argon2, Params, Version};
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequestParts, Path, State};
use axum::http::{request::Parts, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone)]
pub struct Config {
    pub db: PathBuf,
    /// read the client address from CF-Connecting-IP / X-Forwarded-For (only behind a proxy that sets it)
    pub trust_proxy: bool,
    /// a session not used for this long ends
    pub idle_secs: i64,
    /// a session ends this long after sign-in, used or not
    pub max_secs: i64,
    pub limits: Limits,
}
#[derive(Debug, Clone)]
pub struct Limits {
    pub register_per_ip_hour: u32,
    pub login_per_ip_15m: u32,
    pub login_fail_per_user_15m: u32,
    pub recover_per_ip_hour: u32,
    pub recover_fail_per_user_hour: u32,
    pub sync_per_user_15m: u32,
}
impl Default for Limits {
    fn default() -> Self {
        Limits {
            register_per_ip_hour: 10,
            login_per_ip_15m: 40,
            login_fail_per_user_15m: 8,
            recover_per_ip_hour: 10,
            recover_fail_per_user_hour: 5,
            sync_per_user_15m: 900,
        }
    }
}
impl Config {
    pub fn new(db: PathBuf) -> Config {
        Config {
            db,
            trust_proxy: false,
            idle_secs: 30 * 86_400,
            max_secs: 180 * 86_400,
            limits: Limits::default(),
        }
    }
}

pub struct App {
    db: Mutex<Connection>,
    cfg: Config,
    /// bounds concurrent Argon2 work: each hash holds 19 MiB and a core for tens of milliseconds
    hashing: tokio::sync::Semaphore,
    windows: Mutex<HashMap<String, (u32, i64)>>,
    /// verified when the username doesn't exist, so a miss costs as much as a wrong password
    dummy: String,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
fn argon() -> Argon2<'static> {
    Argon2::new(
        Algorithm::Argon2id,
        Version::V0x13,
        Params::new(19 * 1024, 2, 1, None).expect("valid Argon2 parameters"),
    )
}
fn hash_secret(secret: &str) -> Result<String, Fail> {
    let salt = SaltString::generate(&mut OsRng);
    argon()
        .hash_password(secret.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|_| Fail::Internal("hashing failed"))
}
fn verify_secret(secret: &str, phc: &str) -> bool {
    PasswordHash::new(phc)
        .map(|h| argon().verify_password(secret.as_bytes(), &h).is_ok())
        .unwrap_or(false)
}
fn random_bytes<const N: usize>() -> Result<[u8; N], Fail> {
    let mut b = [0u8; N];
    getrandom::getrandom(&mut b).map_err(|_| Fail::Internal("no secure random source"))?;
    Ok(b)
}
fn b64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut s = String::new();
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..=c.len() {
            s.push(A[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    s
}
fn token_hash(token: &str) -> String {
    Sha256::digest(token.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
/// 25 Crockford base32 characters (125 bits) in five groups: ABCDE-FGHJK-…
fn new_recovery_code() -> Result<String, Fail> {
    const A: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let b: [u8; 25] = random_bytes()?;
    let chars: Vec<char> = b.iter().map(|x| A[(x & 31) as usize] as char).collect();
    Ok(chars
        .chunks(5)
        .map(|c| c.iter().collect::<String>())
        .collect::<Vec<_>>()
        .join("-"))
}

impl App {
    pub fn open(cfg: Config) -> Result<Arc<App>, String> {
        let db = Connection::open(&cfg.db).map_err(|e| e.to_string())?;
        migrate(&db).map_err(|e| e.to_string())?;
        Ok(Arc::new(App {
            db: Mutex::new(db),
            cfg,
            hashing: tokio::sync::Semaphore::new(4),
            windows: Mutex::new(HashMap::new()),
            dummy: hash_secret("frost-dummy-password").map_err(|_| "hashing failed".to_string())?,
        }))
    }
    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|p| p.into_inner())
    }
    /// Counts an attempt in a fixed window; Err(seconds to wait) once the window is full.
    fn hit(&self, key: String, max: u32, window: i64) -> Result<(), Fail> {
        let t = now();
        let mut w = self.windows.lock().unwrap_or_else(|p| p.into_inner());
        if w.len() > 50_000 {
            w.retain(|_, (_, start)| t - *start < 3600);
        }
        let e = w.entry(key).or_insert((0, t));
        if t - e.1 >= window {
            *e = (0, t);
        }
        if e.0 >= max {
            return Err(Fail::Limited(window - (t - e.1)));
        }
        e.0 += 1;
        Ok(())
    }
    /// Whether a window is already full, without counting an attempt.
    fn full(&self, key: &str, max: u32, window: i64) -> Result<(), Fail> {
        let t = now();
        let w = self.windows.lock().unwrap_or_else(|p| p.into_inner());
        match w.get(key) {
            Some((n, start)) if t - start < window && *n >= max => {
                Err(Fail::Limited(window - (t - start)))
            }
            _ => Ok(()),
        }
    }
    async fn hash(&self, secrets: Vec<String>) -> Result<Vec<String>, Fail> {
        let _slot = self
            .hashing
            .acquire()
            .await
            .map_err(|_| Fail::Internal("closed"))?;
        tokio::task::spawn_blocking(move || secrets.iter().map(|s| hash_secret(s)).collect())
            .await
            .map_err(|_| Fail::Internal("hashing task failed"))?
    }
    async fn verify(&self, secret: String, phc: Option<String>) -> Result<bool, Fail> {
        let _slot = self
            .hashing
            .acquire()
            .await
            .map_err(|_| Fail::Internal("closed"))?;
        let dummy = self.dummy.clone();
        tokio::task::spawn_blocking(move || match phc {
            Some(p) => verify_secret(&secret, &p),
            None => {
                verify_secret(&secret, &dummy);
                false
            }
        })
        .await
        .map_err(|_| Fail::Internal("hashing task failed"))
    }
    fn new_session(
        &self,
        user: i64,
        username: &str,
        device: &str,
        recovery: Option<String>,
    ) -> Result<Session, Fail> {
        let token = format!("fst_{}", b64url(&random_bytes::<32>()?));
        let t = now();
        let expires = t + self.cfg.idle_secs.min(self.cfg.max_secs);
        self.db()
            .execute(
                "INSERT INTO sessions (user_id, token_hash, device, created, last_seen, expires) VALUES (?1, ?2, ?3, ?4, ?4, ?5)",
                params![user, token_hash(&token), device, t, expires],
            )
            .map_err(Fail::db)?;
        Ok(Session {
            token,
            username: username.to_string(),
            expires,
            recovery_code: recovery,
        })
    }
    /// Makes `username` an admin or takes it away. Only the command line calls this: no request can.
    pub fn set_admin(&self, username: &str, admin: bool) -> Result<(), String> {
        let n = self
            .db()
            .execute(
                "UPDATE users SET admin = ?1 WHERE username_key = ?2",
                params![admin, username_key(username)],
            )
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err(format!("There's no account named {username}."));
        }
        Ok(())
    }
    /// Test helper: moves every session's clock back, as if `secs` had passed.
    #[doc(hidden)]
    pub fn age_sessions(&self, secs: i64) {
        let _ = self.db().execute(
            "UPDATE sessions SET created = created - ?1, last_seen = last_seen - ?1, expires = expires - ?1",
            [secs],
        );
    }
    /// Test helper: the stored hashes of a user (to prove nothing is stored in the clear).
    #[doc(hidden)]
    pub fn stored(&self, username: &str) -> Option<(String, String, Vec<String>)> {
        let db = self.db();
        let (id, pw, rc): (i64, String, String) = db
            .query_row(
                "SELECT id, pw_hash, recovery_hash FROM users WHERE username_key = ?1",
                [username_key(username)],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .ok()??;
        let mut st = db
            .prepare("SELECT token_hash FROM sessions WHERE user_id = ?1")
            .ok()?;
        let toks = st
            .query_map([id], |r| r.get::<_, String>(0))
            .ok()?
            .filter_map(Result::ok)
            .collect();
        Some((pw, rc, toks))
    }
}

fn migrate(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    )?;
    let v: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if v < 1 {
        db.execute_batch(
            "BEGIN;
             CREATE TABLE users (
               id INTEGER PRIMARY KEY,
               username TEXT NOT NULL,
               username_key TEXT NOT NULL UNIQUE,
               pw_hash TEXT NOT NULL,
               recovery_hash TEXT NOT NULL,
               created INTEGER NOT NULL,
               pw_changed INTEGER NOT NULL
             );
             CREATE TABLE sessions (
               id INTEGER PRIMARY KEY,
               user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               token_hash TEXT NOT NULL UNIQUE,
               device TEXT NOT NULL,
               created INTEGER NOT NULL,
               last_seen INTEGER NOT NULL,
               expires INTEGER NOT NULL
             );
             CREATE INDEX sessions_user ON sessions(user_id);
             PRAGMA user_version = 1;
             COMMIT;",
        )?;
    }
    if v < 2 {
        // sync: one row per synced thing; users.rev counts every write so devices can ask for
        // "everything after revision N"
        db.execute_batch(
            "BEGIN;
             ALTER TABLE users ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
             CREATE TABLE records (
               user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
               kind TEXT NOT NULL,
               key TEXT NOT NULL,
               rev INTEGER NOT NULL,
               data TEXT,
               PRIMARY KEY (user_id, kind, key)
             );
             CREATE INDEX records_rev ON records(user_id, rev);
             PRAGMA user_version = 2;
             COMMIT;",
        )?;
    }
    if v < 3 {
        // admin: may manage other accounts; locked: can't sign in, sessions are refused
        db.execute_batch(
            "BEGIN;
             ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE users ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
             PRAGMA user_version = 3;
             COMMIT;",
        )?;
    }
    Ok(())
}

// ------------------------------------------------------------------ errors

#[derive(Debug)]
pub enum Fail {
    Invalid(String),
    Taken,
    Credentials(&'static str),
    Unauthorized,
    Forbidden(&'static str),
    NotFound,
    Limited(i64),
    Internal(&'static str),
}
impl Fail {
    fn db(e: rusqlite::Error) -> Fail {
        eprintln!("database error: {e}");
        Fail::Internal("database error")
    }
}
impl IntoResponse for Fail {
    fn into_response(self) -> Response {
        let retry = if let Fail::Limited(s) = self {
            Some(s.max(1))
        } else {
            None
        };
        let (status, error, message) = match self {
            Fail::Invalid(m) => (StatusCode::BAD_REQUEST, "invalid", m),
            Fail::Taken => (
                StatusCode::CONFLICT,
                "taken",
                "That username is taken. Choose another.".into(),
            ),
            Fail::Credentials(m) => (StatusCode::UNAUTHORIZED, "credentials", m.into()),
            Fail::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "You're signed out. Sign in again.".into(),
            ),
            Fail::Forbidden(m) => (StatusCode::FORBIDDEN, "forbidden", m.into()),
            Fail::NotFound => (StatusCode::NOT_FOUND, "not_found", "Not found.".into()),
            Fail::Limited(s) => (
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                format!(
                    "Too many attempts. Try again in {} minute(s).",
                    (s.max(1) + 59) / 60
                ),
            ),
            Fail::Internal(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "Something went wrong on the account server.".into(),
            ),
        };
        let mut r = (
            status,
            Json(ApiError {
                error: error.into(),
                message,
            }),
        )
            .into_response();
        if let Some(v) = retry.and_then(|s| HeaderValue::from_str(&s.to_string()).ok()) {
            r.headers_mut().insert("Retry-After", v);
        }
        r
    }
}

// ------------------------------------------------------------------ request helpers

fn client_ip(app: &App, headers: &HeaderMap, addr: SocketAddr) -> IpAddr {
    if app.cfg.trust_proxy {
        if let Some(ip) = forwarded_ip(headers) {
            return ip;
        }
    }
    addr.ip()
}

/// The caller's address as the proxy saw it. Cloudflare's CF-Connecting-IP is always set by Cloudflare
/// itself; otherwise the LAST X-Forwarded-For entry, the one our proxy added. Earlier entries come from
/// the caller and could be made up to dodge the rate limits.
fn forwarded_ip(headers: &HeaderMap) -> Option<IpAddr> {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    header("cf-connecting-ip")
        .and_then(|v| v.trim().parse().ok())
        .or_else(|| {
            header("x-forwarded-for")
                .and_then(|v| v.rsplit(',').next())
                .and_then(|v| v.trim().parse().ok())
        })
}
fn device_of(d: &str) -> Result<String, Fail> {
    let d: String = d
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string();
    if d.chars().count() > DEVICE_MAX {
        return Err(Fail::Invalid("The device name is too long.".into()));
    }
    Ok(if d.is_empty() {
        "Unknown device".into()
    } else {
        d
    })
}

/// The signed-in user behind `Authorization: Bearer fst_…`.
pub struct Auth {
    user: i64,
    session: i64,
    username: String,
    admin: bool,
}
impl FromRequestParts<Arc<App>> for Auth {
    type Rejection = Fail;
    async fn from_request_parts(parts: &mut Parts, app: &Arc<App>) -> Result<Auth, Fail> {
        let token = parts
            .headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .filter(|t| t.starts_with("fst_") && t.len() < 100)
            .ok_or(Fail::Unauthorized)?;
        let t = now();
        let db = app.db();
        type Row = (i64, i64, String, i64, i64, i64, bool, bool);
        let row: Option<Row> = db
            .query_row(
                "SELECT s.id, s.user_id, u.username, s.created, s.last_seen, s.expires, u.admin, u.locked FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1",
                [token_hash(token)],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
            )
            .optional()
            .map_err(Fail::db)?;
        let (session, user, username, created, last_seen, expires, admin, locked) =
            row.ok_or(Fail::Unauthorized)?;
        if expires <= t || locked {
            let _ = db.execute("DELETE FROM sessions WHERE id = ?1", [session]);
            return Err(Fail::Unauthorized);
        }
        // sliding expiry, written at most every 5 minutes
        if t - last_seen > 300 {
            let exp = (t + app.cfg.idle_secs).min(created + app.cfg.max_secs);
            db.execute(
                "UPDATE sessions SET last_seen = ?1, expires = ?2 WHERE id = ?3",
                params![t, exp, session],
            )
            .map_err(Fail::db)?;
        }
        Ok(Auth {
            user,
            session,
            username,
            admin,
        })
    }
}

// ------------------------------------------------------------------ handlers

type Ip = ConnectInfo<SocketAddr>;

async fn register(
    State(app): State<Arc<App>>,
    ConnectInfo(addr): Ip,
    headers: HeaderMap,
    Json(c): Json<Credentials>,
) -> Result<Json<Session>, Fail> {
    let username = c.username.trim().to_string();
    check_username(&username).map_err(Fail::Invalid)?;
    check_password(&c.password, &username).map_err(Fail::Invalid)?;
    let device = device_of(&c.device)?;
    let ip = client_ip(&app, &headers, addr);
    app.hit(
        format!("reg:{ip}"),
        app.cfg.limits.register_per_ip_hour,
        3600,
    )?;
    // cheap early answer; the UNIQUE index below is what actually decides
    let exists: Option<i64> = app
        .db()
        .query_row(
            "SELECT id FROM users WHERE username_key = ?1",
            [username_key(&username)],
            |r| r.get(0),
        )
        .optional()
        .map_err(Fail::db)?;
    if exists.is_some() {
        return Err(Fail::Taken);
    }
    let code = new_recovery_code()?;
    let h = app
        .hash(vec![c.password, normalize_recovery(&code)])
        .await?;
    let t = now();
    let id = {
        let db = app.db();
        match db.execute(
            "INSERT INTO users (username, username_key, pw_hash, recovery_hash, created, pw_changed) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![username, username_key(&username), h[0], h[1], t],
        ) {
            Ok(_) => db.last_insert_rowid(),
            Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation => return Err(Fail::Taken),
            Err(e) => return Err(Fail::db(e)),
        }
    };
    Ok(Json(app.new_session(id, &username, &device, Some(code))?))
}

const WRONG_LOGIN: &str = "Wrong username or password.";

async fn login(
    State(app): State<Arc<App>>,
    ConnectInfo(addr): Ip,
    headers: HeaderMap,
    Json(c): Json<Credentials>,
) -> Result<Json<Session>, Fail> {
    let device = device_of(&c.device)?;
    if c.password.chars().count() > PASSWORD_MAX || c.username.len() > 64 {
        return Err(Fail::Credentials(WRONG_LOGIN));
    }
    let ip = client_ip(&app, &headers, addr);
    let key = username_key(&c.username);
    let ukey = format!("loginfail:{key}");
    let l = &app.cfg.limits;
    app.hit(format!("login:{ip}"), l.login_per_ip_15m, 900)?;
    app.full(&ukey, l.login_fail_per_user_15m, 900)?;
    let row: Option<(i64, String, String, bool)> = app
        .db()
        .query_row(
            "SELECT id, username, pw_hash, locked FROM users WHERE username_key = ?1",
            [&key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(Fail::db)?;
    let ok = app
        .verify(c.password, row.as_ref().map(|r| r.2.clone()))
        .await?;
    match row {
        Some((_, _, _, true)) if ok => Err(Fail::Forbidden(LOCKED)),
        Some((id, name, _, _)) if ok => Ok(Json(app.new_session(id, &name, &device, None)?)),
        _ => {
            let _ = app.hit(ukey, l.login_fail_per_user_15m, 900);
            Err(Fail::Credentials(WRONG_LOGIN))
        }
    }
}

async fn logout(State(app): State<Arc<App>>, a: Auth) -> Result<StatusCode, Fail> {
    app.db()
        .execute("DELETE FROM sessions WHERE id = ?1", [a.session])
        .map_err(Fail::db)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn me(State(app): State<Arc<App>>, a: Auth) -> Result<Json<Me>, Fail> {
    let created: i64 = app
        .db()
        .query_row("SELECT created FROM users WHERE id = ?1", [a.user], |r| {
            r.get(0)
        })
        .map_err(Fail::db)?;
    Ok(Json(Me {
        username: a.username,
        created,
        admin: a.admin,
    }))
}

async fn sessions(State(app): State<Arc<App>>, a: Auth) -> Result<Json<Vec<SessionInfo>>, Fail> {
    let db = app.db();
    let mut st = db
        .prepare("SELECT id, device, created, last_seen, expires FROM sessions WHERE user_id = ?1 AND expires > ?2 ORDER BY last_seen DESC")
        .map_err(Fail::db)?;
    let v = st
        .query_map(params![a.user, now()], |r| {
            let id: i64 = r.get(0)?;
            Ok(SessionInfo {
                id,
                device: r.get(1)?,
                created: r.get(2)?,
                last_seen: r.get(3)?,
                expires: r.get(4)?,
                current: id == a.session,
            })
        })
        .map_err(Fail::db)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Fail::db)?;
    Ok(Json(v))
}

async fn revoke(
    State(app): State<Arc<App>>,
    a: Auth,
    Path(id): Path<i64>,
) -> Result<StatusCode, Fail> {
    let n = app
        .db()
        .execute(
            "DELETE FROM sessions WHERE id = ?1 AND user_id = ?2",
            params![id, a.user],
        )
        .map_err(Fail::db)?;
    if n == 0 {
        return Err(Fail::NotFound);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn revoke_others(State(app): State<Arc<App>>, a: Auth) -> Result<StatusCode, Fail> {
    app.db()
        .execute(
            "DELETE FROM sessions WHERE user_id = ?1 AND id <> ?2",
            params![a.user, a.session],
        )
        .map_err(Fail::db)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn confirm_password(app: &App, a: &Auth, password: String) -> Result<(), Fail> {
    let ukey = format!("loginfail:{}", username_key(&a.username));
    app.full(&ukey, app.cfg.limits.login_fail_per_user_15m, 900)?;
    let phc: String = app
        .db()
        .query_row("SELECT pw_hash FROM users WHERE id = ?1", [a.user], |r| {
            r.get(0)
        })
        .map_err(Fail::db)?;
    if app.verify(password, Some(phc)).await? {
        Ok(())
    } else {
        let _ = app.hit(ukey, app.cfg.limits.login_fail_per_user_15m, 900);
        Err(Fail::Credentials("That password isn't right."))
    }
}

/// Changing the password signs out every other device.
async fn change_password(
    State(app): State<Arc<App>>,
    a: Auth,
    Json(c): Json<ChangePassword>,
) -> Result<StatusCode, Fail> {
    check_password(&c.new, &a.username).map_err(Fail::Invalid)?;
    confirm_password(&app, &a, c.current).await?;
    let h = app.hash(vec![c.new]).await?;
    let db = app.db();
    db.execute(
        "UPDATE users SET pw_hash = ?1, pw_changed = ?2 WHERE id = ?3",
        params![h[0], now(), a.user],
    )
    .map_err(Fail::db)?;
    db.execute(
        "DELETE FROM sessions WHERE user_id = ?1 AND id <> ?2",
        params![a.user, a.session],
    )
    .map_err(Fail::db)?;
    Ok(StatusCode::NO_CONTENT)
}

/// A new recovery code replaces the old one, which stops working.
async fn new_recovery(
    State(app): State<Arc<App>>,
    a: Auth,
    Json(c): Json<Confirm>,
) -> Result<Json<RecoveryCode>, Fail> {
    confirm_password(&app, &a, c.password).await?;
    let code = new_recovery_code()?;
    let h = app.hash(vec![normalize_recovery(&code)]).await?;
    app.db()
        .execute(
            "UPDATE users SET recovery_hash = ?1 WHERE id = ?2",
            params![h[0], a.user],
        )
        .map_err(Fail::db)?;
    Ok(Json(RecoveryCode {
        recovery_code: code,
    }))
}

/// Username + recovery code → new password. Every session ends, the code is used up and a new
/// one is issued.
async fn recover(
    State(app): State<Arc<App>>,
    ConnectInfo(addr): Ip,
    headers: HeaderMap,
    Json(r): Json<Recover>,
) -> Result<Json<Session>, Fail> {
    let device = device_of(&r.device)?;
    let ip = client_ip(&app, &headers, addr);
    let key = username_key(&r.username);
    let l = &app.cfg.limits;
    app.hit(format!("recover:{ip}"), l.recover_per_ip_hour, 3600)?;
    let ukey = format!("recoverfail:{key}");
    app.full(&ukey, l.recover_fail_per_user_hour, 3600)?;
    let row: Option<(i64, String, String, bool)> = app
        .db()
        .query_row(
            "SELECT id, username, recovery_hash, locked FROM users WHERE username_key = ?1",
            [&key],
            |rw| Ok((rw.get(0)?, rw.get(1)?, rw.get(2)?, rw.get(3)?)),
        )
        .optional()
        .map_err(Fail::db)?;
    let code = normalize_recovery(&r.recovery_code);
    let ok = code.len() == 25 && app.verify(code, row.as_ref().map(|x| x.2.clone())).await?;
    if ok && row.as_ref().is_some_and(|x| x.3) {
        return Err(Fail::Forbidden(LOCKED));
    }
    let Some((id, name, _, _)) = row.filter(|_| ok) else {
        let _ = app.hit(ukey, l.recover_fail_per_user_hour, 3600);
        return Err(Fail::Credentials(
            "That username and recovery code don't match.",
        ));
    };
    check_password(&r.new_password, &name).map_err(Fail::Invalid)?;
    let fresh = new_recovery_code()?;
    let h = app
        .hash(vec![r.new_password, normalize_recovery(&fresh)])
        .await?;
    {
        let db = app.db();
        db.execute(
            "UPDATE users SET pw_hash = ?1, recovery_hash = ?2, pw_changed = ?3 WHERE id = ?4",
            params![h[0], h[1], now(), id],
        )
        .map_err(Fail::db)?;
        db.execute("DELETE FROM sessions WHERE user_id = ?1", [id])
            .map_err(Fail::db)?;
    }
    Ok(Json(app.new_session(id, &name, &device, Some(fresh))?))
}

/// Deletes the account and everything stored with it. The username becomes free again.
async fn delete_account(
    State(app): State<Arc<App>>,
    a: Auth,
    Json(c): Json<Confirm>,
) -> Result<StatusCode, Fail> {
    confirm_password(&app, &a, c.password).await?;
    app.db()
        .execute("DELETE FROM users WHERE id = ?1", [a.user])
        .map_err(Fail::db)?;
    Ok(StatusCode::NO_CONTENT)
}

// ------------------------------------------------------------------ admin

const LOCKED: &str = "This account is locked. Ask the server's owner to unlock it.";

/// Every account: names, dates and counts only. Never a password hash, a session token or synced data.
async fn admin_users(State(app): State<Arc<App>>, a: Auth) -> Result<Json<Vec<AdminUser>>, Fail> {
    if !a.admin {
        return Err(Fail::Forbidden(NOT_ADMIN));
    }
    let t = now();
    let db = app.db();
    let mut st = db
        .prepare(
            "SELECT u.username, u.created, u.admin, u.locked,
                    (SELECT MAX(last_seen) FROM sessions WHERE user_id = u.id),
                    (SELECT COUNT(*) FROM sessions WHERE user_id = u.id AND expires > ?1),
                    (SELECT COUNT(*) FROM records WHERE user_id = u.id AND data IS NOT NULL)
             FROM users u ORDER BY u.created DESC",
        )
        .map_err(Fail::db)?;
    let users = st
        .query_map([t], |r| {
            Ok(AdminUser {
                username: r.get(0)?,
                created: r.get(1)?,
                admin: r.get(2)?,
                locked: r.get(3)?,
                last_seen: r.get(4)?,
                devices: r.get(5)?,
                synced: r.get(6)?,
            })
        })
        .map_err(Fail::db)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(Fail::db)?;
    Ok(Json(users))
}

const NOT_ADMIN: &str = "Only an admin can do that.";

/// Lock, unlock, sign out everywhere, or delete another account. Admins can't act on admins
/// (themselves included), so no admin can be locked out by another.
async fn admin_act(
    State(app): State<Arc<App>>,
    a: Auth,
    Path(username): Path<String>,
    Json(r): Json<AdminAction>,
) -> Result<StatusCode, Fail> {
    if !a.admin {
        return Err(Fail::Forbidden(NOT_ADMIN));
    }
    let db = app.db();
    let target: Option<(i64, bool)> = db
        .query_row(
            "SELECT id, admin FROM users WHERE username_key = ?1",
            [username_key(&username)],
            |x| Ok((x.get(0)?, x.get(1)?)),
        )
        .optional()
        .map_err(Fail::db)?;
    let (id, admin) = target.ok_or(Fail::NotFound)?;
    if admin {
        return Err(Fail::Forbidden("Admin accounts can't be changed here."));
    }
    let sql = match r.action.as_str() {
        "lock" => "UPDATE users SET locked = 1 WHERE id = ?1",
        "unlock" => "UPDATE users SET locked = 0 WHERE id = ?1",
        "sign_out" => "DELETE FROM sessions WHERE user_id = ?1",
        "delete" => "DELETE FROM users WHERE id = ?1",
        _ => return Err(Fail::Invalid("Unknown action.".into())),
    };
    db.execute(sql, [id]).map_err(Fail::db)?;
    if r.action == "lock" {
        db.execute("DELETE FROM sessions WHERE user_id = ?1", [id])
            .map_err(Fail::db)?;
    }
    Ok(StatusCode::NO_CONTENT)
}

// ------------------------------------------------------------------ sync

#[derive(Deserialize)]
struct Since {
    #[serde(default)]
    since: i64,
}

/// Every record changed after revision `since`, oldest first, a page at a time.
async fn pull(
    State(app): State<Arc<App>>,
    a: Auth,
    axum::extract::Query(q): axum::extract::Query<Since>,
) -> Result<Json<crate::sync::Pull>, Fail> {
    use crate::sync::{Pull, Record, PULL_PAGE};
    app.hit(
        format!("sync:{}", a.user),
        app.cfg.limits.sync_per_user_15m,
        900,
    )?;
    let db = app.db();
    let top: i64 = db
        .query_row("SELECT rev FROM users WHERE id = ?1", [a.user], |r| {
            r.get(0)
        })
        .map_err(Fail::db)?;
    let reset = q.since > top || q.since < 0;
    let since = if reset { 0 } else { q.since };
    let mut st = db
        .prepare("SELECT kind, key, rev, data FROM records WHERE user_id = ?1 AND rev > ?2 ORDER BY rev LIMIT ?3")
        .map_err(Fail::db)?;
    let mut records = st
        .query_map(params![a.user, since, PULL_PAGE as i64 + 1], |r| {
            let data: Option<String> = r.get(3)?;
            Ok(Record {
                kind: r.get(0)?,
                key: r.get(1)?,
                rev: r.get(2)?,
                data: data.and_then(|d| serde_json::from_str(&d).ok()),
            })
        })
        .map_err(Fail::db)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(Fail::db)?;
    let more = records.len() > PULL_PAGE;
    records.truncate(PULL_PAGE);
    let rev = if more {
        records.last().map_or(since, |r| r.rev)
    } else {
        top
    };
    Ok(Json(Pull {
        records,
        rev,
        more,
        reset,
    }))
}

/// Stores changes made on a known revision; a change whose record moved on since is refused with
/// the current record. All of a push is one transaction.
async fn push(
    State(app): State<Arc<App>>,
    a: Auth,
    Json(p): Json<crate::sync::Push>,
) -> Result<Json<crate::sync::PushResult>, Fail> {
    use crate::sync::{check_change, Outcome, PushResult, Record, ACCOUNT_MAX_BYTES, PUSH_MAX};
    app.hit(
        format!("sync:{}", a.user),
        app.cfg.limits.sync_per_user_15m,
        900,
    )?;
    if p.changes.len() > PUSH_MAX {
        return Err(Fail::Invalid(format!(
            "At most {PUSH_MAX} changes at a time."
        )));
    }
    for c in &p.changes {
        check_change(c).map_err(Fail::Invalid)?;
    }
    let mut db = app.db();
    let tx = db.transaction().map_err(Fail::db)?;
    let mut results = Vec::with_capacity(p.changes.len());
    for c in p.changes {
        let cur: Option<(i64, Option<String>)> = tx
            .query_row(
                "SELECT rev, data FROM records WHERE user_id = ?1 AND kind = ?2 AND key = ?3",
                params![a.user, c.kind, c.key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(Fail::db)?;
        let cur_rev = cur.as_ref().map_or(0, |x| x.0);
        if cur_rev != c.base_rev {
            results.push(Outcome::Conflict {
                current: Record {
                    kind: c.kind,
                    key: c.key,
                    rev: cur_rev,
                    data: cur
                        .and_then(|x| x.1)
                        .and_then(|d| serde_json::from_str(&d).ok()),
                },
            });
            continue;
        }
        let rev: i64 = tx
            .query_row(
                "UPDATE users SET rev = rev + 1 WHERE id = ?1 RETURNING rev",
                [a.user],
                |r| r.get(0),
            )
            .map_err(Fail::db)?;
        let data = c.data.as_ref().map(|d| d.to_string());
        tx.execute(
            "INSERT INTO records (user_id, kind, key, rev, data) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(user_id, kind, key) DO UPDATE SET rev = ?4, data = ?5",
            params![a.user, c.kind, c.key, rev, data],
        )
        .map_err(Fail::db)?;
        results.push(Outcome::Ok { rev });
    }
    let used: i64 = tx
        .query_row(
            "SELECT COALESCE(SUM(LENGTH(data)), 0) FROM records WHERE user_id = ?1",
            [a.user],
            |r| r.get(0),
        )
        .map_err(Fail::db)?;
    if used > ACCOUNT_MAX_BYTES {
        return Err(Fail::Invalid(
            "Your synced data has reached its size limit.".into(),
        ));
    }
    tx.commit().map_err(Fail::db)?;
    Ok(Json(PushResult { results }))
}

async fn health() -> &'static str {
    "ok"
}

/// One line per request: method, path, status, time. Never a body or a header.
async fn log_line(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let (m, p, t) = (
        req.method().clone(),
        req.uri().path().to_string(),
        std::time::Instant::now(),
    );
    let r = next.run(req).await;
    eprintln!(
        "{m} {p} {} {}ms",
        r.status().as_u16(),
        t.elapsed().as_millis()
    );
    r
}

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/v1/health", get(health))
        .route("/v1/register", post(register))
        .route("/v1/login", post(login))
        .route("/v1/logout", post(logout))
        .route("/v1/me", get(me))
        .route("/v1/sessions", get(sessions))
        .route("/v1/sessions/{id}", delete(revoke))
        .route("/v1/sessions/revoke-others", post(revoke_others))
        .route("/v1/password", post(change_password))
        .route("/v1/recovery-code", post(new_recovery))
        .route("/v1/recover", post(recover))
        .route("/v1/account", delete(delete_account))
        .route("/v1/admin/users", get(admin_users))
        .route("/v1/admin/users/{username}", post(admin_act))
        .route(
            "/v1/sync",
            get(pull)
                .post(push)
                .layer(DefaultBodyLimit::max(24 * 1024 * 1024)),
        )
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(axum::middleware::from_fn(log_line))
        .with_state(app)
}

/// Serves until `shutdown` resolves.
pub async fn serve(
    app: Arc<App>,
    listener: tokio::net::TcpListener,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    axum::serve(
        listener,
        router(app).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_are_argon2id_salted_and_verify() {
        let a = hash_secret("correct horse").unwrap();
        let b = hash_secret("correct horse").unwrap();
        assert!(a.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert_ne!(a, b, "a fresh salt each time");
        assert!(verify_secret("correct horse", &a));
        assert!(!verify_secret("correct horsf", &a));
        assert!(!verify_secret("x", "not a hash"));
    }

    #[test]
    fn recovery_codes_and_tokens() {
        let c = new_recovery_code().unwrap();
        assert_eq!(c.len(), 29);
        assert_eq!(normalize_recovery(&c).len(), 25);
        assert_eq!(
            normalize_recovery(&c.to_lowercase()),
            normalize_recovery(&c)
        );
        assert_ne!(c, new_recovery_code().unwrap());
        assert_eq!(token_hash("x").len(), 64);
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
    }
}

#[cfg(test)]
mod forwarded_tests {
    use super::forwarded_ip;
    use axum::http::HeaderMap;

    fn h(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut m = HeaderMap::new();
        for (k, v) in pairs {
            m.insert(*k, v.parse().unwrap());
        }
        m
    }

    #[test]
    fn a_made_up_forwarded_address_is_ignored() {
        // the caller sent "1.2.3.4"; the proxy appended the real address
        let got = forwarded_ip(&h(&[("x-forwarded-for", "1.2.3.4, 203.0.113.9")]));
        assert_eq!(got, Some("203.0.113.9".parse().unwrap()));
    }

    #[test]
    fn cloudflare_address_wins() {
        let got = forwarded_ip(&h(&[
            ("x-forwarded-for", "1.2.3.4, 198.51.100.7"),
            ("cf-connecting-ip", "198.51.100.7"),
        ]));
        assert_eq!(got, Some("198.51.100.7".parse().unwrap()));
        assert_eq!(forwarded_ip(&h(&[("x-forwarded-for", "junk")])), None);
        assert_eq!(forwarded_ip(&HeaderMap::new()), None);
    }
}
