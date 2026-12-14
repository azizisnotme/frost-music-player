//! End-to-end: a real server on a loopback port with a throwaway database, driven by the real client.

use frost_account::client::{Client, Error};
use frost_account::server::{serve, App, Config, Limits};
use std::sync::Arc;

struct Server {
    app: Arc<App>,
    client: Client,
    _dir: TempDir,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}
impl Drop for Server {
    fn drop(&mut self) {
        if let Some(s) = self.stop.take() {
            let _ = s.send(());
        }
    }
}

struct TempDir(std::path::PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn start(limits: Limits) -> Server {
    let dir = std::env::temp_dir().join(format!(
        "frost-account-test-{}-{}",
        std::process::id(),
        rand_suffix()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config::new(dir.join("accounts.db"));
    cfg.limits = limits;
    let app = App::open(cfg).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let a = app.clone();
    tokio::spawn(async move {
        let _ = serve(a, listener, async {
            let _ = rx.await;
        })
        .await;
    });
    Server {
        app,
        client: Client::new(&base).unwrap(),
        _dir: TempDir(dir),
        stop: Some(tx),
    }
}
fn rand_suffix() -> u64 {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}
fn roomy() -> Limits {
    Limits {
        register_per_ip_hour: 1000,
        login_per_ip_15m: 1000,
        login_fail_per_user_15m: 1000,
        recover_per_ip_hour: 1000,
        recover_fail_per_user_hour: 1000,
    }
}
fn code(e: Result<impl Sized, Error>) -> String {
    match e {
        Ok(_) => "ok".into(),
        Err(e) => e.code().to_string(),
    }
}

const PW: &str = "correct horse battery";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn register_login_and_unique_names() {
    let s = start(roomy()).await;
    let c = &s.client;
    let a = c.register("Olivia", PW, "Windows · test").await.unwrap();
    assert_eq!(a.username, "Olivia");
    assert!(a.token.starts_with("fst_") && a.token.len() > 40);
    let rc = a
        .recovery_code
        .clone()
        .expect("a recovery code at registration");
    assert_eq!(rc.len(), 29);

    // the same name in any case is taken; the message says so
    for name in ["Olivia", "olivia", "OLIVIA", " olivia "] {
        match c.register(name, PW, "x").await {
            Err(Error::Api {
                status: 409,
                error,
                message,
            }) => {
                assert_eq!(error, "taken");
                assert!(message.contains("taken"));
            }
            other => panic!("{name}: {other:?}"),
        }
    }
    // invalid input is rejected by the client and, sent raw, by the server
    assert_eq!(code(c.register("a", PW, "x").await), "invalid");
    assert_eq!(code(c.register("frost", PW, "x").await), "invalid");
    assert_eq!(code(c.register("newname", "short", "x").await), "invalid");

    // login is case-insensitive on the name, exact on the password
    let l = c.login("OLIVIA", PW, "Mac · test").await.unwrap();
    assert_eq!(l.username, "Olivia");
    assert!(
        l.recovery_code.is_none(),
        "the recovery code is only shown when made"
    );
    assert_eq!(c.me(&l.token).await.unwrap().username, "Olivia");

    // a wrong password and an unknown user get the same answer
    let wrong = c
        .login("olivia", "correct horse batterY", "x")
        .await
        .unwrap_err();
    let nobody = c.login("nobody-here", PW, "x").await.unwrap_err();
    assert_eq!(wrong, nobody);
    assert_eq!(wrong.code(), "credentials");

    // nothing is stored in the clear
    let (pw, rch, toks) = s.app.stored("olivia").unwrap();
    assert!(pw.starts_with("$argon2id$") && !pw.contains(PW));
    assert!(rch.starts_with("$argon2id$") && !rch.contains(&rc.replace('-', "")));
    assert_eq!(toks.len(), 2);
    for t in &toks {
        assert_eq!(t.len(), 64);
        assert!(t != &a.token && t != &l.token);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn racing_registrations_have_one_winner() {
    let s = start(roomy()).await;
    let mut tasks = Vec::new();
    for i in 0..24 {
        let c = s.client.clone();
        let name = if i % 2 == 0 { "RaceName" } else { "racename" };
        tasks.push(tokio::spawn(
            async move { c.register(name, PW, "race").await },
        ));
    }
    let mut ok = 0;
    let mut taken = 0;
    for t in tasks {
        match t.await.unwrap() {
            Ok(_) => ok += 1,
            Err(e) if e.code() == "taken" => taken += 1,
            Err(e) => panic!("{e:?}"),
        }
    }
    assert_eq!((ok, taken), (1, 23));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sessions_logout_revoke_and_expiry() {
    let s = start(roomy()).await;
    let c = &s.client;
    let a = c.register("devices", PW, "Windows").await.unwrap();
    let b = c.login("devices", PW, "iPhone").await.unwrap();
    let d = c.login("devices", PW, "Android").await.unwrap();

    let list = c.sessions(&a.token).await.unwrap();
    assert_eq!(list.len(), 3);
    assert_eq!(list.iter().filter(|x| x.current).count(), 1);
    assert!(list.iter().any(|x| x.device == "iPhone"));

    // revoke one other device
    let iphone = list.iter().find(|x| x.device == "iPhone").unwrap().id;
    c.revoke(&a.token, iphone).await.unwrap();
    assert_eq!(code(c.me(&b.token).await), "unauthorized");
    // another account can't revoke this one's sessions
    let other = c.register("someone-else", PW, "x").await.unwrap();
    let android = c
        .sessions(&d.token)
        .await
        .unwrap()
        .into_iter()
        .find(|x| x.current)
        .unwrap()
        .id;
    assert_eq!(code(c.revoke(&other.token, android).await), "not_found");
    assert!(c.me(&d.token).await.is_ok());

    // sign out everywhere else
    c.revoke_others(&a.token).await.unwrap();
    assert_eq!(code(c.me(&d.token).await), "unauthorized");
    assert_eq!(c.sessions(&a.token).await.unwrap().len(), 1);

    // logout ends this session
    c.logout(&a.token).await.unwrap();
    assert_eq!(code(c.me(&a.token).await), "unauthorized");

    // a session unused for longer than the idle limit has ended
    let e = c.login("devices", PW, "old").await.unwrap();
    s.app.age_sessions(31 * 86_400);
    assert_eq!(code(c.me(&e.token).await), "unauthorized");

    // garbage tokens
    assert_eq!(code(c.me("fst_not-a-real-token").await), "unauthorized");
    assert_eq!(code(c.me("").await), "unauthorized");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn password_change_and_recovery() {
    let s = start(roomy()).await;
    let c = &s.client;
    let a = c.register("recover-me", PW, "Windows").await.unwrap();
    let first_code = a.recovery_code.clone().unwrap();
    let other = c.login("recover-me", PW, "Phone").await.unwrap();

    // change password: needs the current one, ends the other devices
    assert_eq!(
        code(
            c.change_password(&a.token, "not it at all", "a new long password")
                .await
        ),
        "credentials"
    );
    c.change_password(&a.token, PW, "a new long password")
        .await
        .unwrap();
    assert_eq!(code(c.me(&other.token).await), "unauthorized");
    assert!(c.me(&a.token).await.is_ok());
    assert_eq!(code(c.login("recover-me", PW, "x").await), "credentials");

    // recovery with a wrong code fails, with the right one (typed loosely) works
    assert_eq!(
        code(
            c.recover(
                "recover-me",
                "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA",
                "third password here",
                "x"
            )
            .await
        ),
        "credentials"
    );
    assert_eq!(
        code(
            c.recover("nobody-at-all", &first_code, "third password here", "x")
                .await
        ),
        "credentials"
    );
    let typed = first_code.to_lowercase().replace('-', " ");
    let r = c
        .recover("RECOVER-ME", &typed, "third password here", "Laptop")
        .await
        .unwrap();
    let second_code = r
        .recovery_code
        .clone()
        .expect("a fresh code after recovery");
    assert_ne!(second_code, first_code);
    // every earlier session ended; the old code and the old password no longer work
    assert_eq!(code(c.me(&a.token).await), "unauthorized");
    assert_eq!(
        code(
            c.recover("recover-me", &first_code, "fourth password here", "x")
                .await
        ),
        "credentials"
    );
    assert_eq!(
        code(c.login("recover-me", "a new long password", "x").await),
        "credentials"
    );
    assert!(c
        .login("recover-me", "third password here", "x")
        .await
        .is_ok());

    // a new code on request replaces the previous one
    assert_eq!(
        code(c.new_recovery_code(&r.token, "wrong password!").await),
        "credentials"
    );
    let third = c
        .new_recovery_code(&r.token, "third password here")
        .await
        .unwrap()
        .recovery_code;
    assert_eq!(
        code(
            c.recover("recover-me", &second_code, "fifth password here", "x")
                .await
        ),
        "credentials"
    );
    assert!(c
        .recover("recover-me", &third, "fifth password here", "x")
        .await
        .is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delete_account_frees_the_name() {
    let s = start(roomy()).await;
    let c = &s.client;
    let a = c.register("leaving", PW, "x").await.unwrap();
    let b = c.login("leaving", PW, "y").await.unwrap();
    assert_eq!(
        code(c.delete_account(&a.token, "wrong password!").await),
        "credentials"
    );
    c.delete_account(&a.token, PW).await.unwrap();
    assert_eq!(code(c.me(&b.token).await), "unauthorized");
    assert_eq!(code(c.login("leaving", PW, "x").await), "credentials");
    assert!(s.app.stored("leaving").is_none());
    assert!(c
        .register("Leaving", "another good password", "x")
        .await
        .is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn brute_force_is_rate_limited() {
    let s = start(Limits {
        register_per_ip_hour: 3,
        login_per_ip_15m: 1000,
        login_fail_per_user_15m: 5,
        recover_per_ip_hour: 1000,
        recover_fail_per_user_hour: 3,
    })
    .await;
    let c = &s.client;
    c.register("target-name", PW, "x").await.unwrap();
    for _ in 0..5 {
        assert_eq!(
            code(c.login("target-name", "wrong password 1", "x").await),
            "credentials"
        );
    }
    // the account is now locked for a while, even for the right password, and says so
    match c.login("Target-Name", PW, "x").await {
        Err(Error::Api {
            status: 429,
            error,
            message,
        }) => {
            assert_eq!(error, "rate_limited");
            assert!(message.contains("minute"));
        }
        other => panic!("{other:?}"),
    }
    // other accounts aren't affected
    c.register("bystander", PW, "x").await.unwrap();
    assert!(c.login("bystander", PW, "x").await.is_ok());
    // registrations per address are limited (3 per hour here; 2 used)
    assert!(c.register("third-one", PW, "x").await.is_ok());
    assert_eq!(
        code(c.register("fourth-one", PW, "x").await),
        "rate_limited"
    );
    // recovery guesses are limited per account
    for _ in 0..3 {
        assert_eq!(
            code(
                c.recover(
                    "bystander",
                    "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA",
                    "new password here",
                    "x"
                )
                .await
            ),
            "credentials"
        );
    }
    assert_eq!(
        code(
            c.recover(
                "bystander",
                "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA",
                "new password here",
                "x"
            )
            .await
        ),
        "rate_limited"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn malformed_requests_are_rejected() {
    let s = start(roomy()).await;
    let base = s.client.base().to_string();
    let http = reqwest::Client::new();
    // not JSON, missing fields, oversized body
    let r = http
        .post(format!("{base}/v1/register"))
        .body("not json")
        .header("content-type", "application/json")
        .send()
        .await
        .unwrap();
    assert!(r.status().is_client_error());
    let r = http
        .post(format!("{base}/v1/login"))
        .json(&serde_json::json!({"username": "x"}))
        .send()
        .await
        .unwrap();
    assert!(r.status().is_client_error());
    let big = "x".repeat(20_000);
    let r = http
        .post(format!("{base}/v1/login"))
        .json(&serde_json::json!({"username": "x", "password": big}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 413);
    // a raw request that skips the client's checks still meets the server's
    let r = http
        .post(format!("{base}/v1/register"))
        .json(&serde_json::json!({"username": "bad name!", "password": PW}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 400);
    let r = http
        .post(format!("{base}/v1/register"))
        .json(&serde_json::json!({"username": "goodname", "password": "1234"}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 400);
    let r = http
        .post(format!("{base}/v1/register"))
        .json(
            &serde_json::json!({"username": "goodname", "password": PW, "device": "d".repeat(65)}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 400);
}
