//! Looking for a newer Frost on phones, where Tauri's updater doesn't exist: GitHub's own record of the
//! latest release, and a download that is only kept when its size and SHA-256 match that record.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path;
use std::time::Duration;

/// `FROST_UPDATE_URL` at build time points a test build at a test server.
const API: &str = match option_env!("FROST_UPDATE_URL") {
    Some(u) => u,
    None => "https://api.github.com/repos/azizisnotme/frost-music-player/releases/latest",
};
const FILES: &str = match option_env!("FROST_UPDATE_URL") {
    Some(u) => u,
    None => "https://github.com/azizisnotme/frost-music-player/releases/download/",
};
const MAX: u64 = 300 << 20;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Release {
    pub version: String,
    pub notes: String,
    pub date: String,
    #[serde(skip)]
    url: String,
    #[serde(skip)]
    size: u64,
    #[serde(skip)]
    sha256: String,
}

#[derive(Deserialize)]
struct Latest {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    assets: Vec<Asset>,
}
#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    digest: Option<String>,
    browser_download_url: String,
}

fn triple(v: &str) -> Option<[u64; 3]> {
    let mut p = v.strip_prefix('v').unwrap_or(v).split('.');
    let mut n = || p.next()?.parse().ok();
    let r = [n()?, n()?, n()?];
    p.next().is_none().then_some(r)
}

/// The release in GitHub's answer, if it is newer than `current` and has a file ending in `suffix`.
fn pick(l: Latest, current: &str, suffix: &str) -> Option<Release> {
    if triple(&l.tag_name)? <= triple(current)? {
        return None;
    }
    let a = l.assets.into_iter().find(|a| a.name.ends_with(suffix))?;
    let sha256 = a.digest?.strip_prefix("sha256:")?.to_ascii_lowercase();
    let good = a.browser_download_url.starts_with(FILES) && a.size <= MAX && sha256.len() == 64;
    good.then(|| Release {
        version: l.tag_name.trim_start_matches('v').to_string(),
        notes: l.body.unwrap_or_default(),
        date: l.published_at.unwrap_or_default(),
        url: a.browser_download_url,
        size: a.size,
        sha256,
    })
}

fn client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent("Frost")
        .https_only(API.starts_with("https://"))
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .build()
}

pub async fn check(current: &str, suffix: &str) -> anyhow::Result<Option<Release>> {
    let r = client()?.get(API).send().await?.error_for_status()?;
    Ok(pick(r.json().await?, current, suffix))
}

/// Saves the release's file as `to`. Anything but the exact file GitHub lists is thrown away.
pub async fn download(
    r: &Release,
    to: &Path,
    progress: impl FnMut(u64, u64),
) -> anyhow::Result<()> {
    save(client()?, r, to, progress).await
}

async fn save(
    http: reqwest::Client,
    r: &Release,
    to: &Path,
    mut progress: impl FnMut(u64, u64),
) -> anyhow::Result<()> {
    let part = to.with_extension("part");
    let got = async {
        let mut res = http.get(&r.url).send().await?.error_for_status()?;
        let mut f = std::fs::File::create(&part)?;
        let (mut hash, mut n) = (Sha256::new(), 0u64);
        while let Some(c) = res.chunk().await? {
            n += c.len() as u64;
            anyhow::ensure!(n <= r.size, "the file is larger than the release says");
            hash.update(&c);
            f.write_all(&c)?;
            progress(n, r.size);
        }
        f.sync_all()?;
        let sum: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        anyhow::ensure!(
            n == r.size && sum == r.sha256,
            "the file arrived damaged; try again"
        );
        Ok(std::fs::rename(&part, to)?)
    }
    .await;
    if got.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    got
}

#[cfg(test)]
mod tests {
    use super::*;

    fn latest(tag: &str, name: &str, url: &str, digest: Option<&str>) -> Latest {
        serde_json::from_value(serde_json::json!({
            "tag_name": tag, "body": null, "published_at": "2026-12-22T00:00:00Z",
            "assets": [
                { "name": "latest.json", "size": 1, "digest": null, "browser_download_url": "x" },
                { "name": name, "size": 5, "digest": digest, "browser_download_url": url },
            ]
        }))
        .unwrap()
    }

    #[test]
    fn offers_only_a_newer_release_with_a_checkable_file_from_frosts_own_page() {
        let sum = format!("sha256:{}", "a".repeat(64));
        let (apk, url) = ("F_android-arm64.apk", format!("{FILES}v2.10.0/F.apk"));
        let try_ = |tag, name, url: &str, d| pick(latest(tag, name, url, d), "2.9.1", "-arm64.apk");
        // 2.10 is newer than 2.9, whatever the letters say
        assert_eq!(
            try_("v2.10.0", apk, &url, Some(&sum)).unwrap().version,
            "2.10.0"
        );
        assert!(try_("v2.9.1", apk, &url, Some(&sum)).is_none());
        assert!(try_("v2.9.0", apk, &url, Some(&sum)).is_none());
        assert!(try_("nightly", apk, &url, Some(&sum)).is_none());
        // the phone file isn't there yet, or can't be checked, or lies elsewhere
        assert!(try_("v2.10.0", "F.msi", &url, Some(&sum)).is_none());
        assert!(try_("v2.10.0", apk, &url, None).is_none());
        assert!(try_("v2.10.0", apk, "https://evil.example/F.apk", Some(&sum)).is_none());
    }

    #[tokio::test]
    async fn keeps_only_the_exact_file() {
        let srv = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/f", srv.server_addr().to_ip().unwrap());
        std::thread::spawn(move || {
            for rq in srv.incoming_requests() {
                let _ = rq.respond(tiny_http::Response::from_string("frost"));
            }
        });
        let dir = std::env::temp_dir().join(format!("frost-upd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let to = dir.join("f.apk");
        let sum = |b: &[u8]| -> String {
            Sha256::digest(b)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        let mut r = Release {
            version: String::new(),
            notes: String::new(),
            date: String::new(),
            url,
            size: 5,
            sha256: sum(b"other"),
        };
        let http = reqwest::Client::new;
        assert!(save(http(), &r, &to, |_, _| {}).await.is_err());
        assert!(!to.exists() && !to.with_extension("part").exists());
        r.sha256 = sum(b"frost");
        r.size = 4;
        assert!(save(http(), &r, &to, |_, _| {}).await.is_err());
        r.size = 5;
        save(http(), &r, &to, |_, _| {}).await.unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"frost");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
