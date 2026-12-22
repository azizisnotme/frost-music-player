//! What the Cloudflare account server (`accounts.js`) shares with the apps and the standalone server:
//! the input rules and the Argon2id hashes, so an account works on either server.
//!
//! JavaScript writes a JSON array `[operation, argument…]` at `alloc(len)`, calls `call()` and
//! reads the JSON answer, whose length `answer_len()` gives. The object is single-threaded.

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use frost_account::{check_password, check_username, normalize_recovery, sync, username_key};
use serde_json::{json, Value};
use std::sync::Mutex;

static BUF: Mutex<Vec<u8>> = Mutex::new(Vec::new());

/// The same parameters as `server.rs` (OWASP: 19 MiB, 2 passes, 1 lane).
fn argon() -> Argon2<'static> {
    Argon2::new(
        Algorithm::Argon2id,
        Version::V0x13,
        Params::new(19 * 1024, 2, 1, None).expect("valid Argon2 parameters"),
    )
}

fn hash(secret: &str, salt: &Value) -> Option<String> {
    let salt: Vec<u8> = serde_json::from_value(salt.clone()).ok()?;
    if salt.len() < 16 {
        return None;
    }
    let salt = SaltString::encode_b64(&salt).ok()?;
    let h = argon().hash_password(secret.as_bytes(), &salt).ok()?;
    Some(h.to_string())
}

fn verify(secret: &str, phc: &str) -> bool {
    PasswordHash::new(phc)
        .map(|h| argon().verify_password(secret.as_bytes(), &h).is_ok())
        .unwrap_or(false)
}

/// The answer to one operation; `None` when the request itself is malformed. A rule answers with the
/// sentence to show, or null when the input is fine.
fn answer(input: &[u8]) -> Option<Value> {
    let v: Vec<Value> = serde_json::from_slice(input).ok()?;
    let s = |i: usize| v.get(i).and_then(Value::as_str);
    Some(match s(0)? {
        "username" => json!(check_username(s(1)?).err()),
        "password" => json!(check_password(s(1)?, s(2)?).err()),
        "key" => json!(username_key(s(1)?)),
        "recovery" => json!(normalize_recovery(s(1)?)),
        "hash" => json!(hash(s(1)?, v.get(2)?)?),
        "verify" => json!(verify(s(1)?, s(2)?)),
        "changes" => {
            let all: Vec<sync::Change> = serde_json::from_value(v.get(1)?.clone()).ok()?;
            json!(all.iter().find_map(|c| sync::check_change(c).err()))
        }
        _ => return None,
    })
}

fn buf() -> std::sync::MutexGuard<'static, Vec<u8>> {
    BUF.lock().unwrap_or_else(|p| p.into_inner())
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut b = buf();
    *b = vec![0; len];
    b.as_mut_ptr()
}

/// Answers the request in the buffer and replaces it with the answer. Malformed requests answer
/// `{"malformed":true}`.
#[no_mangle]
pub extern "C" fn call() -> *const u8 {
    let input = std::mem::take(&mut *buf());
    let out = answer(&input).unwrap_or_else(|| json!({"malformed": true}));
    let mut b = buf();
    *b = out.to_string().into_bytes();
    b.as_ptr()
}

#[no_mangle]
pub extern "C" fn answer_len() -> usize {
    buf().len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(v: Value) -> Value {
        answer(v.to_string().as_bytes()).unwrap_or_else(|| json!("malformed"))
    }

    #[test]
    fn hashes_match_the_standalone_servers_format() {
        let salt: Vec<u8> = (0..16).collect();
        let h = ask(json!(["hash", "correct horse", salt]));
        let h = h.as_str().unwrap();
        assert!(h.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"), "{h}");
        assert_eq!(ask(json!(["verify", "correct horse", h])), json!(true));
        assert_eq!(ask(json!(["verify", "correct horsf", h])), json!(false));
        assert_eq!(ask(json!(["verify", "x", "not a hash"])), json!(false));
        assert_eq!(ask(json!(["hash", "x", [1, 2]])), json!("malformed"));
    }

    #[test]
    fn rules_answer_with_a_sentence_or_null() {
        assert_eq!(ask(json!(["username", "olivia"])), Value::Null);
        assert!(ask(json!(["username", "frost"])).is_string());
        assert!(ask(json!(["password", "short", ""])).is_string());
        assert_eq!(ask(json!(["key", " OliVia "])), json!("olivia"));
        let ok = json!({"kind": "like", "key": "k", "base_rev": 0, "data": null});
        assert_eq!(ask(json!(["changes", [ok]])), Value::Null);
        let bad = json!({"kind": "tracks", "key": "k", "base_rev": 0, "data": null});
        assert!(ask(json!(["changes", [ok, bad]])).is_string());
        assert_eq!(ask(json!(["changes", [{"kind": 1}]])), json!("malformed"));
        assert_eq!(ask(json!(["nope"])), json!("malformed"));
    }
}
