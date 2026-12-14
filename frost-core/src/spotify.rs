//! Spotify playlists and albums through Spotify's own Web API, signed in by the user with OAuth
//! (Authorization Code with PKCE). Frost never sees a password and has no client secret: the user
//! registers a Spotify app of their own and gives Frost its Client ID, Spotify's sign-in page runs in
//! the browser, and the code comes back to a one-shot listener on 127.0.0.1. Tokens live in memory
//! only and are never logged.
//!
//! What Spotify allows (developer docs, December 2026): an app in the Personal tier serves at most
//! five users, its owner needs Premium, and Spotify-owned editorial playlists answer 404. Playlist
//! contents come from `GET /playlists/{id}/items`, whose rows carry the track in `item`.

use crate::import::{ITrack, Parsed};
use anyhow::{anyhow, bail, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt;
use std::time::{Duration, Instant};

pub const SCOPES: &str = "playlist-read-private playlist-read-collaborative";
/// The redirect the user registers: `http://127.0.0.1:43219/callback`. With PKCE Spotify accepts
/// any loopback port as long as the path matches, so a busy port falls back to a free one.
pub const PORT: u16 = 43219;
pub const PATH: &str = "/callback";
pub const ACCOUNTS: &str = "https://accounts.spotify.com";
pub const API: &str = "https://api.spotify.com/v1";
const MAX_PAGES: usize = 200;

pub fn b64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut s = String::with_capacity(bytes.len() * 4 / 3 + 2);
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
/// RFC 7636 S256: base64url(sha256(verifier)), no padding.
pub fn challenge(verifier: &str) -> String {
    b64url(&Sha256::digest(verifier.as_bytes()))
}
/// A random URL-safe string from the OS generator (verifier: 64 bytes → 86 characters).
pub fn random_token(bytes: usize) -> Result<String> {
    let mut b = vec![0u8; bytes];
    getrandom::getrandom(&mut b).map_err(|e| anyhow!("no secure random source: {e}"))?;
    Ok(b64url(&b))
}
/// Spotify Client IDs are 32 hex characters; anything else is a paste mistake.
pub fn valid_client_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}
fn dec(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                match u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16)
                {
                    Ok(v) => {
                        out.push(v);
                        i += 3;
                        continue;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            b'+' => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
pub fn query(q: &str) -> Vec<(String, String)> {
    q.split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (dec(k), dec(v))
        })
        .collect()
}

pub fn authorize_url(client_id: &str, redirect: &str, state: &str, challenge: &str) -> String {
    format!(
        "{ACCOUNTS}/authorize?client_id={}&response_type=code&redirect_uri={}&state={}&scope={}&code_challenge_method=S256&code_challenge={}",
        enc(client_id),
        enc(redirect),
        enc(state),
        enc(SCOPES),
        enc(challenge)
    )
}

/// A Spotify playlist or album link (web, intl, short `spotify:` URI) → ("playlist" | "album", id).
pub fn link(url: &str) -> Option<(&'static str, String)> {
    let u = url.trim();
    let rest = if let Some(r) = u.strip_prefix("spotify:") {
        r.replace(':', "/")
    } else {
        let after = u.split_once("://").map(|x| x.1).unwrap_or(u);
        let (host, path) = after.split_once('/').unwrap_or((after, ""));
        if !(host == "open.spotify.com" || host == "play.spotify.com") {
            return None;
        }
        path.to_string()
    };
    let rest = rest.split(['?', '#']).next().unwrap_or("");
    let mut seg = rest
        .split('/')
        .filter(|s| !s.is_empty() && !s.starts_with("intl-"));
    let kind = match seg.next()? {
        "playlist" => "playlist",
        "album" => "album",
        _ => return None,
    };
    let id = seg.next()?;
    (id.len() >= 16 && id.len() <= 32 && id.bytes().all(|b| b.is_ascii_alphanumeric()))
        .then(|| (kind, id.to_string()))
}

#[derive(Clone)]
pub struct Token {
    pub access: String,
    pub refresh: String,
    pub expires: Instant,
    pub client_id: String,
}
impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Token(<redacted>)")
    }
}
impl Token {
    pub fn fresh(&self) -> bool {
        Instant::now() + Duration::from_secs(60) < self.expires
    }
}

/// Binds the loopback listener: the registered port when free, any port otherwise.
pub fn listen() -> Result<(tiny_http::Server, String)> {
    let s = tiny_http::Server::http(("127.0.0.1", PORT))
        .or_else(|_| tiny_http::Server::http(("127.0.0.1", 0)))
        .map_err(|e| anyhow!("couldn't open a local port for the sign-in: {e}"))?;
    let port = s.server_addr().to_ip().map(|a| a.port()).unwrap_or(PORT);
    Ok((s, format!("http://127.0.0.1:{port}{PATH}")))
}

const PAGE: &str = "<!doctype html><meta charset=utf-8><title>Frost</title><body style=\"font:16px system-ui;background:#0b1220;color:#e0f2fe;display:grid;place-items:center;height:90vh\"><div>";

/// Waits for Spotify to send the browser back. Other requests (favicon, a stray tab) are answered and
/// ignored; a wrong `state` is rejected; the user saying no ends the wait with that reason.
pub fn wait_for_code(server: &tiny_http::Server, state: &str, timeout: Duration) -> Result<String> {
    let end = Instant::now() + timeout;
    loop {
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            bail!("the Spotify sign-in wasn't finished in time");
        }
        let Some(req) = server.recv_timeout(left.min(Duration::from_millis(500)))? else {
            continue;
        };
        let url = req.url().to_string();
        let (path, q) = url.split_once('?').unwrap_or((&url, ""));
        if path != PATH {
            let _ = req.respond(tiny_http::Response::empty(404));
            continue;
        }
        let q = query(q);
        let get = |k: &str| q.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
        let reply = |msg: &str| {
            let html =
                tiny_http::Header::from_bytes("Content-Type", "text/html; charset=utf-8").unwrap();
            tiny_http::Response::from_string(format!("{PAGE}{msg}</div>")).with_header(html)
        };
        if get("state").as_deref() != Some(state) {
            let _ = req.respond(reply(
                "This sign-in link is out of date. Start again from Frost.",
            ));
            continue;
        }
        if let Some(e) = get("error") {
            let _ = req.respond(reply(
                "Spotify sign-in was cancelled. You can close this tab.",
            ));
            bail!("Spotify sign-in was not allowed ({e})");
        }
        let Some(code) = get("code").filter(|c| !c.is_empty()) else {
            let _ = req.respond(reply(
                "Spotify didn't send a sign-in code. Try again from Frost.",
            ));
            bail!("Spotify didn't send a sign-in code");
        };
        let _ = req.respond(reply(
            "<b>Signed in to Spotify.</b><br>You can close this tab and go back to Frost.",
        ));
        return Ok(code);
    }
}

fn token_of(v: &Value, client_id: &str, old_refresh: &str) -> Result<Token> {
    let access = v["access_token"].as_str().unwrap_or("").to_string();
    if access.is_empty() {
        bail!(
            "Spotify didn't return a token ({})",
            v["error_description"]
                .as_str()
                .or(v["error"].as_str())
                .unwrap_or("no reason given")
        );
    }
    Ok(Token {
        access,
        // a refresh response may leave the old refresh token in force
        refresh: v["refresh_token"]
            .as_str()
            .unwrap_or(old_refresh)
            .to_string(),
        expires: Instant::now() + Duration::from_secs(v["expires_in"].as_u64().unwrap_or(3600)),
        client_id: client_id.to_string(),
    })
}
async fn post_form(http: &reqwest::Client, url: &str, form: &[(&str, &str)]) -> Result<Value> {
    let body = form
        .iter()
        .map(|(k, v)| format!("{}={}", enc(k), enc(v)))
        .collect::<Vec<_>>()
        .join("&");
    let r = http
        .post(url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .timeout(Duration::from_secs(20))
        .send()
        .await?;
    Ok(r.json::<Value>().await.unwrap_or(Value::Null))
}
pub async fn exchange(
    http: &reqwest::Client,
    accounts: &str,
    client_id: &str,
    code: &str,
    verifier: &str,
    redirect: &str,
) -> Result<Token> {
    let v = post_form(
        http,
        &format!("{accounts}/api/token"),
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect),
            ("client_id", client_id),
            ("code_verifier", verifier),
        ],
    )
    .await?;
    token_of(&v, client_id, "")
}
pub async fn refresh(http: &reqwest::Client, accounts: &str, t: &Token) -> Result<Token> {
    let v = post_form(
        http,
        &format!("{accounts}/api/token"),
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &t.refresh),
            ("client_id", &t.client_id),
        ],
    )
    .await?;
    token_of(&v, &t.client_id, &t.refresh)
}

fn artists(v: &Value) -> String {
    v["artists"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x["name"].as_str())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default()
}
/// One row of a playlist page (`item`, or the deprecated `track`) or an album's track. Podcast
/// episodes are not songs and are counted, not imported.
pub fn track_of(row: &Value, album: &str) -> Option<ITrack> {
    let t = if row["item"].is_object() {
        &row["item"]
    } else if row["track"].is_object() {
        &row["track"]
    } else {
        row
    };
    if t["type"].as_str().is_some_and(|k| k != "track")
        || t["name"].as_str().unwrap_or("").trim().is_empty()
    {
        return None;
    }
    Some(ITrack {
        title: t["name"].as_str().unwrap_or("").trim().to_string(),
        artist: artists(t),
        album: t["album"]["name"].as_str().unwrap_or(album).to_string(),
        dur: t["duration_ms"].as_u64().unwrap_or(0),
        isrc: t["external_ids"]["isrc"]
            .as_str()
            .unwrap_or("")
            .to_uppercase(),
        ..Default::default()
    })
}
/// The tracks of one page, how many rows weren't songs, and the next page if Spotify names one.
pub fn page(v: &Value, album: &str, api: &str) -> (Vec<ITrack>, usize, Option<String>) {
    let rows = v["items"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let tracks: Vec<ITrack> = rows.iter().filter_map(|r| track_of(r, album)).collect();
    let skipped = rows.len() - tracks.len();
    // the token only ever goes back to Spotify's API
    let next = v["next"]
        .as_str()
        .filter(|n| n.starts_with(&format!("{api}/")))
        .map(str::to_string);
    (tracks, skipped, next)
}

async fn get(http: &reqwest::Client, token: &str, url: &str) -> Result<Value> {
    let r = http
        .get(url)
        .bearer_auth(token)
        .timeout(Duration::from_secs(20))
        .send()
        .await?;
    let status = r.status().as_u16();
    if status == 200 {
        return Ok(r.json::<Value>().await?);
    }
    let body: Value = r.json().await.unwrap_or(Value::Null);
    let reason = body["error"]["message"].as_str().unwrap_or("");
    Err(anyhow!(match status {
        401 => "Spotify ended the sign-in. Sign in to Spotify again from the import page.".to_string(),
        403 => format!("Spotify refused access ({reason}). An app in Spotify's Personal tier only works for the accounts added to it in the Spotify developer dashboard."),
        404 => "Spotify didn't share this list. Spotify-owned editorial and personalised playlists (Discover Weekly, Daily Mix…) aren't available to other apps, and private playlists of other people can't be read.".to_string(),
        429 => "Spotify asked Frost to slow down (rate or quota limit). Wait a minute and try again.".to_string(),
        _ => format!("Spotify answered {status} {reason}"),
    }))
}

/// Reads a whole playlist or album, in order, duplicates kept.
pub async fn fetch(
    http: &reqwest::Client,
    api: &str,
    token: &str,
    kind: &str,
    id: &str,
) -> Result<Parsed> {
    let (meta, first) = if kind == "album" {
        let m = get(http, token, &format!("{api}/albums/{id}")).await?;
        let first = m["tracks"].clone();
        (m, first)
    } else {
        let m = get(
            http,
            token,
            &format!("{api}/playlists/{id}?fields=name,images,owner(display_name)"),
        )
        .await?;
        let first = get(
            http,
            token,
            &format!("{api}/playlists/{id}/items?limit=100&additional_types=track"),
        )
        .await?;
        (m, first)
    };
    let album = if kind == "album" {
        meta["name"].as_str().unwrap_or("")
    } else {
        ""
    };
    let mut p = Parsed {
        name: meta["name"].as_str().unwrap_or("").trim().to_string(),
        source: "spotify".into(),
        label: if kind == "album" {
            "Spotify album".into()
        } else {
            "Spotify playlist".into()
        },
        art: meta["images"][0]["url"].as_str().unwrap_or("").to_string(),
        ..Default::default()
    };
    let (mut skipped, mut cur, mut pages) = (0, first, 0);
    loop {
        let (t, s, next) = page(&cur, album, api);
        p.tracks.extend(t);
        skipped += s;
        pages += 1;
        let Some(next) = next else { break };
        if pages >= MAX_PAGES {
            p.warnings.push(format!(
                "Only the first {} rows were read: the list is longer than Frost reads in one go.",
                pages * 100
            ));
            break;
        }
        cur = get(http, token, &next).await?;
    }
    if skipped > 0 {
        p.warnings.push(format!("{skipped} row(s) weren't songs (podcast episodes or removed tracks) and were left out."));
    }
    if p.tracks.is_empty() && p.help.is_empty() {
        p.help = "Spotify returned this list without any songs Frost can read.".into();
    }
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pkce_matches_rfc_7636() {
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let v = random_token(64).unwrap();
        assert_eq!(v.len(), 86);
        assert!(v
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        assert_ne!(v, random_token(64).unwrap());
        assert_eq!(b64url(b"f"), "Zg");
        assert_eq!(b64url(b"fo"), "Zm8");
        assert_eq!(b64url(b"foo"), "Zm9v");
    }

    #[test]
    fn links() {
        assert_eq!(
            link("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc"),
            Some(("playlist", "37i9dQZF1DXcBWIGoYBM5M".into()))
        );
        assert_eq!(
            link("https://open.spotify.com/intl-de/album/4aawyAB9vmqN3uQ7FjRGTy"),
            Some(("album", "4aawyAB9vmqN3uQ7FjRGTy".into()))
        );
        assert_eq!(
            link("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M"),
            Some(("playlist", "37i9dQZF1DXcBWIGoYBM5M".into()))
        );
        assert_eq!(
            link("https://open.spotify.com/track/4aawyAB9vmqN3uQ7FjRGTy"),
            None
        );
        assert_eq!(
            link("https://evil.example/playlist/37i9dQZF1DXcBWIGoYBM5M"),
            None
        );
        assert!(valid_client_id("0123456789abcdef0123456789ABCDEF"));
        assert!(!valid_client_id("0123456789abcdef"));
    }

    #[test]
    fn authorize_url_carries_pkce_and_scopes() {
        let u = authorize_url("abc", "http://127.0.0.1:43219/callback", "st", "ch");
        assert!(u.starts_with(
            "https://accounts.spotify.com/authorize?client_id=abc&response_type=code"
        ));
        assert!(u.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A43219%2Fcallback"));
        assert!(u.contains("code_challenge_method=S256&code_challenge=ch"));
        assert!(u.contains("scope=playlist-read-private%20playlist-read-collaborative"));
        assert_eq!(
            query("code=a%2Bb&state=x+y&e"),
            vec![
                ("code".into(), "a+b".into()),
                ("state".into(), "x y".into()),
                ("e".into(), "".into())
            ]
        );
        assert_eq!(dec("100%"), "100%");
    }

    #[test]
    fn items_page_in_order_with_duplicates_episodes_left_out() {
        let v = json!({
            "items": [
                {"added_at": "x", "is_local": false, "item": {"type": "track", "name": "Teardrop", "artists": [{"name": "Massive Attack"}], "album": {"name": "Mezzanine"}, "duration_ms": 330773, "external_ids": {"isrc": "gbaaa9800157"}}},
                {"item": {"type": "episode", "name": "A podcast"}},
                {"track": {"type": "track", "name": "Sjálfsmynd", "artists": [{"name": "Sigur Rós"}, {"name": "Jónsi"}], "album": {"name": "()"}, "duration_ms": 1000}},
                {"item": {"type": "track", "name": "Teardrop", "artists": [{"name": "Massive Attack"}], "album": {"name": "Mezzanine"}, "duration_ms": 330773}},
                {"item": null},
                {"is_local": true, "item": {"type": "track", "name": "My demo", "artists": [{"name": "Me"}], "album": {"name": ""}, "duration_ms": 0}}
            ],
            "next": "https://api.spotify.com/v1/playlists/x/items?offset=100&limit=100"
        });
        let (t, skipped, next) = page(&v, "", API);
        assert_eq!(
            t.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(),
            ["Teardrop", "Sjálfsmynd", "Teardrop", "My demo"]
        );
        assert_eq!(t[0].isrc, "GBAAA9800157");
        assert_eq!(t[1].artist, "Sigur Rós, Jónsi");
        assert_eq!(skipped, 2);
        assert!(next.is_some());
        let (_, _, next) = page(
            &json!({"items": [], "next": "https://elsewhere.example/steal"}),
            "",
            API,
        );
        assert_eq!(next, None, "the token is never sent outside Spotify's API");
        let (t, _, _) = page(
            &json!({"items": [{"name": "Song", "artists": [{"name": "A"}], "duration_ms": 5}]}),
            "The Album",
            API,
        );
        assert_eq!(t[0].album, "The Album");
    }

    #[test]
    fn token_is_never_printed() {
        let t = Token {
            access: "secret-a".into(),
            refresh: "secret-r".into(),
            expires: Instant::now(),
            client_id: "c".into(),
        };
        assert!(!format!("{t:?}").contains("secret"));
        assert!(token_of(&json!({"error": "invalid_grant"}), "c", "").is_err());
        let r = token_of(
            &json!({"access_token": "a2", "expires_in": 3600}),
            "c",
            "old",
        )
        .unwrap();
        assert_eq!(r.refresh, "old");
    }

    /// The whole flow against stand-ins on 127.0.0.1: the browser's redirect (wrong state first, then a
    /// favicon, then the real one), the token endpoint, and two pages of playlist items.
    #[tokio::test]
    async fn sign_in_and_fetch_against_local_stand_ins() {
        let (server, redirect) = listen().unwrap();
        assert!(redirect.starts_with("http://127.0.0.1:") && redirect.ends_with("/callback"));
        let r2 = redirect.clone();
        let browser = std::thread::spawn(move || {
            let c = reqwest::blocking::Client::new();
            let bad = c
                .get(format!("{r2}?code=nope&state=old"))
                .send()
                .unwrap()
                .text()
                .unwrap();
            assert!(bad.contains("out of date"));
            let base = r2.trim_end_matches("/callback");
            assert_eq!(
                c.get(format!("{base}/favicon.ico"))
                    .send()
                    .unwrap()
                    .status()
                    .as_u16(),
                404
            );
            c.get(format!("{r2}?code=the-code&state=s1"))
                .send()
                .unwrap()
                .text()
                .unwrap()
        });
        let code = wait_for_code(&server, "s1", Duration::from_secs(10)).unwrap();
        assert_eq!(code, "the-code");
        assert!(browser.join().unwrap().contains("Signed in"));
        drop(server);

        // token endpoint and API on one local server
        let api = tiny_http::Server::http(("127.0.0.1", 0)).unwrap();
        let base = format!(
            "http://127.0.0.1:{}",
            api.server_addr().to_ip().unwrap().port()
        );
        let b2 = base.clone();
        let srv = std::thread::spawn(move || {
            let mut seen = vec![];
            for _ in 0..4 {
                let mut req = api.recv().unwrap();
                let mut body = String::new();
                req.as_reader().read_to_string(&mut body).unwrap();
                let auth = req
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("Authorization"))
                    .map(|h| h.value.to_string())
                    .unwrap_or_default();
                seen.push((req.url().to_string(), auth, body));
                let url = req.url().to_string();
                let out = if url == "/api/token" {
                    json!({"access_token": "tok", "refresh_token": "ref", "expires_in": 3600})
                } else if url.contains("/items?offset=100") {
                    json!({"items": [{"item": {"type": "track", "name": "Two", "artists": [{"name": "B"}], "duration_ms": 2000}}], "next": null})
                } else if url.contains("/items") {
                    json!({"items": [{"item": {"type": "track", "name": "One", "artists": [{"name": "A"}], "duration_ms": 1000}}], "next": format!("{b2}/playlists/p1/items?offset=100&limit=100")})
                } else {
                    json!({"name": "Road trip", "images": [{"url": "https://i.scdn.co/x"}]})
                };
                req.respond(tiny_http::Response::from_string(out.to_string()))
                    .unwrap();
            }
            seen
        });
        let http = reqwest::Client::new();
        let t = exchange(&http, &base, "cid", "the-code", "verifier", &redirect)
            .await
            .unwrap();
        assert!(t.fresh());
        let p = fetch(&http, &base, &t.access, "playlist", "p1")
            .await
            .unwrap();
        assert_eq!(p.name, "Road trip");
        assert_eq!(
            p.tracks
                .iter()
                .map(|t| t.title.as_str())
                .collect::<Vec<_>>(),
            ["One", "Two"]
        );
        let seen = srv.join().unwrap();
        assert!(
            seen[0].2.contains("grant_type=authorization_code")
                && seen[0].2.contains("code_verifier=verifier")
                && !seen[0].2.contains("secret")
        );
        assert!(
            seen[0].1.is_empty(),
            "PKCE sends no Authorization header to the token endpoint"
        );
        assert!(seen[1..].iter().all(|s| s.1 == "Bearer tok"));
    }
}
