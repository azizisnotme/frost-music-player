//! End-to-end: a real server on a loopback port with a throwaway database, driven by the real client.
//! With FROST_WORKER_URL set they drive the Cloudflare server instead (`node dev.mjs server test`).

use frost_account::client::{Client, Error};
use frost_account::server::{serve, App, Config, Limits};
use std::sync::Arc;

struct Server {
    /// None when the tests drive the Cloudflare server
    app: Option<Arc<App>>,
    client: Client,
    _dir: Option<TempDir>,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}
impl Server {
    /// Asks the Cloudflare test server (worker/test/server.js) to look at or change its database.
    async fn ask<T: serde::de::DeserializeOwned>(&self, what: &str, v: serde_json::Value) -> T {
        let r = reqwest::Client::new()
            .post(format!("{}/test/{what}", self.client.base()))
            .json(&v)
            .send()
            .await
            .unwrap();
        assert!(r.status().is_success(), "{what}: {}", r.status());
        r.json().await.unwrap()
    }
    async fn stored(&self, username: &str) -> Option<(String, String, Vec<String>)> {
        match &self.app {
            Some(a) => a.stored(username),
            None => self.ask("stored", json!({"username": username})).await,
        }
    }
    async fn age_sessions(&self, secs: i64) {
        match &self.app {
            Some(a) => a.age_sessions(secs),
            None => self.ask("age", json!({"secs": secs})).await,
        }
    }
    async fn set_admin(&self, username: &str, on: bool) -> bool {
        match &self.app {
            Some(a) => a.set_admin(username, on).is_ok(),
            None => {
                self.ask("admin", json!({"username": username, "on": on}))
                    .await
            }
        }
    }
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
    if let Ok(url) = std::env::var("FROST_WORKER_URL") {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        let name = format!("{}-{}", t.unwrap().as_nanos(), rand_suffix());
        let s = Server {
            app: None,
            client: Client::new(&format!("{url}/t/{name}")).unwrap(),
            _dir: None,
            stop: None,
        };
        let l = json!({
            "register": limits.register_per_ip_hour, "login": limits.login_per_ip_15m,
            "loginFail": limits.login_fail_per_user_15m, "recover": limits.recover_per_ip_hour,
            "recoverFail": limits.recover_fail_per_user_hour, "sync": limits.sync_per_user_15m,
        });
        s.ask::<()>("limits", l).await;
        return s;
    }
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
        app: Some(app),
        client: Client::new(&base).unwrap(),
        _dir: Some(TempDir(dir)),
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
        sync_per_user_15m: 1000,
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
    let (pw, rch, toks) = s.stored("olivia").await.unwrap();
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
    s.age_sessions(31 * 86_400).await;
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
    assert!(s.stored("leaving").await.is_none());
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
        sync_per_user_15m: 1000,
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

// ------------------------------------------------------------------ sync

use frost_account::sync::{Change, Outcome};
use serde_json::json;

fn ch(kind: &str, key: &str, base_rev: i64, data: Option<serde_json::Value>) -> Change {
    Change {
        kind: kind.into(),
        key: key.into(),
        base_rev,
        data,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sync_stores_merges_conflicts_and_pages() {
    let s = start(roomy()).await;
    let c = &s.client;
    let a = c.register("syncer", PW, "A").await.unwrap().token;
    let b = c.login("syncer", PW, "B").await.unwrap().token;

    // empty to start
    let p = c.pull(&a, 0).await.unwrap();
    assert_eq!(
        (p.records.len(), p.rev, p.more, p.reset),
        (0, 0, false, false)
    );

    // A creates a playlist
    let r = c
        .push(
            &a,
            vec![ch(
                "playlist",
                "p1",
                0,
                Some(json!({"name": "Chill", "items": []})),
            )],
        )
        .await
        .unwrap();
    let Outcome::Ok { rev: r1 } = r[0] else {
        panic!("{r:?}")
    };
    // B sees it
    let p = c.pull(&b, 0).await.unwrap();
    assert_eq!(p.records.len(), 1);
    assert_eq!(p.records[0].data.as_ref().unwrap()["name"], "Chill");
    assert_eq!(p.rev, r1);

    // A edits on r1; B, still on r1 too, edits: B's write is refused with A's version
    let r = c
        .push(
            &a,
            vec![ch(
                "playlist",
                "p1",
                r1,
                Some(json!({"name": "Chill A", "items": []})),
            )],
        )
        .await
        .unwrap();
    let Outcome::Ok { rev: r2 } = r[0] else {
        panic!()
    };
    let r = c
        .push(
            &b,
            vec![ch(
                "playlist",
                "p1",
                r1,
                Some(json!({"name": "Chill B", "items": []})),
            )],
        )
        .await
        .unwrap();
    match &r[0] {
        Outcome::Conflict { current } => {
            assert_eq!(current.rev, r2);
            assert_eq!(current.data.as_ref().unwrap()["name"], "Chill A");
        }
        o => panic!("{o:?}"),
    }
    // creating something that already exists is a conflict too
    let r = c
        .push(
            &b,
            vec![ch(
                "playlist",
                "p1",
                0,
                Some(json!({"name": "x", "items": []})),
            )],
        )
        .await
        .unwrap();
    assert!(matches!(r[0], Outcome::Conflict { .. }));
    // B merges and sends on r2: accepted
    let r = c
        .push(
            &b,
            vec![ch(
                "playlist",
                "p1",
                r2,
                Some(json!({"name": "Chill AB", "items": []})),
            )],
        )
        .await
        .unwrap();
    let Outcome::Ok { rev: r3 } = r[0] else {
        panic!()
    };
    assert!(r3 > r2);

    // deleting leaves a record other devices learn from
    let r = c
        .push(&a, vec![ch("playlist", "p1", r3, None)])
        .await
        .unwrap();
    let Outcome::Ok { rev: r4 } = r[0] else {
        panic!()
    };
    let p = c.pull(&b, r3).await.unwrap();
    assert_eq!(p.records.len(), 1);
    assert_eq!((p.records[0].rev, p.records[0].data.clone()), (r4, None));

    // one push, many records; pulling pages through them
    let many: Vec<Change> = (0..700)
        .map(|i| {
            ch(
                "like",
                &format!("yt:v{i}"),
                0,
                Some(json!({"liked": true, "song": {"k": format!("yt:v{i}"), "t": "t", "a": "a"}})),
            )
        })
        .collect();
    let (first, rest) = many.split_at(500);
    assert!(c
        .push(&a, first.to_vec())
        .await
        .unwrap()
        .iter()
        .all(|o| matches!(o, Outcome::Ok { .. })));
    assert!(c
        .push(&a, rest.to_vec())
        .await
        .unwrap()
        .iter()
        .all(|o| matches!(o, Outcome::Ok { .. })));
    let mut since = r4;
    let mut got = 0;
    let mut pages = 0;
    loop {
        let p = c.pull(&b, since).await.unwrap();
        got += p.records.len();
        pages += 1;
        since = p.rev;
        if !p.more {
            break;
        }
    }
    assert_eq!((got, pages), (700, 2));
    // nothing new after that
    assert!(c.pull(&b, since).await.unwrap().records.is_empty());

    // a device that knows a revision the server doesn't is told to start over
    let p = c.pull(&b, since + 1000).await.unwrap();
    assert!(p.reset);
    assert_eq!(p.records.len(), 500);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sync_is_private_validated_and_deleted_with_the_account() {
    let s = start(roomy()).await;
    let c = &s.client;
    let a = c.register("owner-one", PW, "A").await.unwrap().token;
    let o = c.register("owner-two", PW, "B").await.unwrap().token;
    c.push(
        &a,
        vec![ch(
            "settings",
            "settings",
            0,
            Some(json!({"theme": "light"})),
        )],
    )
    .await
    .unwrap();
    // another account sees nothing of it, and its own key space is separate
    assert!(c.pull(&o, 0).await.unwrap().records.is_empty());
    let r = c
        .push(
            &o,
            vec![ch(
                "settings",
                "settings",
                0,
                Some(json!({"theme": "dark"})),
            )],
        )
        .await
        .unwrap();
    assert!(matches!(r[0], Outcome::Ok { .. }));
    assert_eq!(
        c.pull(&a, 0).await.unwrap().records[0]
            .data
            .as_ref()
            .unwrap()["theme"],
        "light"
    );
    // signed-out requests are refused
    assert_eq!(code(c.pull("fst_nope", 0).await), "unauthorized");
    // bad changes are refused whole
    for bad in [
        ch("tracks", "x", 0, None),
        ch("like", "", 0, None),
        ch("like", "a\u{7}", 0, None),
    ] {
        assert_eq!(
            code(c.push(&a, vec![ch("like", "fine", 0, None), bad]).await),
            "invalid"
        );
    }
    assert_eq!(
        c.pull(&a, 0).await.unwrap().records.len(),
        1,
        "nothing of a refused push was kept"
    );
    let too_many: Vec<Change> = (0..501)
        .map(|i| ch("like", &format!("k{i}"), 0, None))
        .collect();
    assert_eq!(code(c.push(&a, too_many).await), "invalid");
    // deleting the account deletes its synced data
    c.delete_account(&a, PW).await.unwrap();
    let a2 = c.register("owner-one", PW, "A").await.unwrap().token;
    assert!(c.pull(&a2, 0).await.unwrap().records.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_existing_accounts_database_is_upgraded_in_place() {
    // a database as phase 1 left it: users and sessions, schema version 1
    let dir = std::env::temp_dir().join(format!("frost-account-mig-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let _cleanup = TempDir(dir.clone());
    let path = dir.join("accounts.db");
    {
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, username_key TEXT NOT NULL UNIQUE, pw_hash TEXT NOT NULL, recovery_hash TEXT NOT NULL, created INTEGER NOT NULL, pw_changed INTEGER NOT NULL);
             CREATE TABLE sessions (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, device TEXT NOT NULL, created INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires INTEGER NOT NULL);
             CREATE INDEX sessions_user ON sessions(user_id);
             PRAGMA user_version = 1;
             INSERT INTO users VALUES (1, 'Kept', 'kept', 'h', 'r', 1, 1);
             INSERT INTO sessions VALUES (1, 1, 'th', 'dev', 1, 1, 99999999999);",
        )
        .unwrap();
    }
    // the server opens and upgrades the file
    let mut cfg = Config::new(path.clone());
    cfg.limits = roomy();
    {
        let app = App::open(cfg.clone()).unwrap();
        drop(app);
    }
    let db = rusqlite::Connection::open(&path).unwrap();
    let v: i64 = db
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 3);
    let cols: Vec<String> = db
        .prepare("SELECT name FROM pragma_table_info('users')")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    for c in ["rev", "admin", "locked"] {
        assert!(cols.contains(&c.to_string()), "{c}");
    }
    // the account and its session are still there
    let kept: (String, i64, i64) = db
        .query_row(
            "SELECT username, rev, (SELECT COUNT(*) FROM sessions) FROM users",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(kept, ("Kept".to_string(), 0, 1));
    // opening again is a no-op
    drop(db);
    App::open(cfg).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn admins_manage_accounts_but_never_see_secrets() {
    let s = start(roomy()).await;
    let c = &s.client;
    let boss = c.register("boss", PW, "x").await.unwrap();
    let joe = c.register("joe", PW, "x").await.unwrap();
    // nobody is an admin until the owner says so on the command line
    assert!(!c.me(&boss.token).await.unwrap().admin);
    assert_eq!(code(c.admin_users(&boss.token).await), "forbidden");
    assert_eq!(
        code(c.admin_act(&joe.token, "boss", "delete").await),
        "forbidden"
    );
    assert!(!s.set_admin("nobody", true).await);
    assert!(s.set_admin("Boss", true).await);
    assert!(c.me(&boss.token).await.unwrap().admin);

    let list = c.admin_users(&boss.token).await.unwrap();
    assert_eq!(list.len(), 2);
    let j = list.iter().find(|u| u.username == "joe").unwrap();
    assert_eq!((j.devices, j.locked, j.admin), (1, false, false));
    let raw = serde_json::to_string(&list).unwrap();
    assert!(!raw.contains("argon2") && !raw.contains("fst_"));

    // lock: signs joe out everywhere and refuses sign-in, even with the right password
    c.admin_act(&boss.token, "joe", "lock").await.unwrap();
    assert_eq!(code(c.me(&joe.token).await), "unauthorized");
    assert_eq!(code(c.login("joe", PW, "x").await), "forbidden");
    assert_eq!(
        code(c.login("joe", "wrong password!", "x").await),
        "credentials"
    );
    c.admin_act(&boss.token, "joe", "unlock").await.unwrap();
    let joe2 = c.login("joe", PW, "y").await.unwrap();
    c.admin_act(&boss.token, "joe", "sign_out").await.unwrap();
    assert_eq!(code(c.me(&joe2.token).await), "unauthorized");

    // admins are off limits, unknown names and actions are refused
    assert_eq!(
        code(c.admin_act(&boss.token, "boss", "delete").await),
        "forbidden"
    );
    assert_eq!(
        code(c.admin_act(&boss.token, "ghost", "lock").await),
        "not_found"
    );
    assert_eq!(
        code(c.admin_act(&boss.token, "joe", "explode").await),
        "invalid"
    );
    assert_eq!(
        code(c.admin_act(&boss.token, "../x", "lock").await),
        "invalid"
    );

    c.admin_act(&boss.token, "joe", "delete").await.unwrap();
    assert!(s.stored("joe").await.is_none());
    assert_eq!(c.admin_users(&boss.token).await.unwrap().len(), 1);
    assert!(s.set_admin("boss", false).await);
    assert_eq!(code(c.admin_users(&boss.token).await), "forbidden");
}
