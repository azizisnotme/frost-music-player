//! Public catalogue data: Deezer's open API (charts, genres, artists, albums, playlists, search)
//! Apple's RSS charts (top songs and albums per country) and the iTunes Search API (song genres). Both are keyless and documented for
//! third-party use. Requests go through Rust so they are cached and only these hosts are reachable.

use crate::cache::Cache;
use anyhow::{anyhow, Result};
use serde_json::Value;
use std::time::Duration;

const ALLOWED: [&str; 3] = [
    "https://api.deezer.com/",
    "https://rss.marketingtools.apple.com/api/v2/",
    // Apple's public iTunes Search API: a song's genre when Deezer doesn't carry the song
    "https://itunes.apple.com/search?",
];

pub fn allowed(url: &str) -> bool {
    ALLOWED.iter().any(|h| url.starts_with(h)) && !url.contains("..")
}

/// Charts move daily, catalogue pages rarely.
pub fn ttl_for(url: &str) -> i64 {
    if url.contains("/chart") || url.contains("/editorial") || url.contains("rss.marketingtools") {
        3 * 3600
    } else if url.contains("/search") {
        24 * 3600
    } else {
        7 * 24 * 3600
    }
}

/// Fetches JSON, serving from cache while fresh and falling back to a stale copy when offline.
pub async fn get(http: &reqwest::Client, cache: &Cache, url: &str) -> Result<Value> {
    fetch(http, cache, url, false).await
}

/// `fresh` skips the cached copy (a user's Refresh); the network failing still falls back to it.
pub async fn fetch(http: &reqwest::Client, cache: &Cache, url: &str, fresh: bool) -> Result<Value> {
    if !allowed(url) {
        return Err(anyhow!("catalogue host not allowed"));
    }
    let key = format!("cat:{url}");
    if let Some(s) = cache.get(&key, ttl_for(url)).filter(|_| !fresh) {
        if let Ok(v) = serde_json::from_str(&s) {
            return Ok(v);
        }
    }
    let fetched = async {
        let text = http
            .get(url)
            .timeout(Duration::from_secs(15))
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?;
        let v: Value = serde_json::from_str(&text)?;
        if let Some(e) = v.get("error") {
            let msg = e.get("message").and_then(Value::as_str).unwrap_or("error");
            return Err(anyhow!("catalogue: {msg}"));
        }
        Ok((text, v))
    }
    .await;
    match fetched {
        Ok((text, v)) => {
            cache.put(&key, &text);
            Ok(v)
        }
        Err(e) => cache
            .get(&key, i64::MAX / 4)
            .and_then(|s| serde_json::from_str(&s).ok())
            .ok_or(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_two_catalogue_hosts_pass() {
        assert!(allowed("https://api.deezer.com/chart/0/tracks"));
        assert!(allowed(
            "https://rss.marketingtools.apple.com/api/v2/us/music/most-played/50/songs.json"
        ));
        assert!(!allowed("https://api.deezer.com.evil.example/x"));
        assert!(!allowed("http://api.deezer.com/chart"));
        assert!(!allowed("https://example.com/"));
        assert!(!allowed("https://api.deezer.com/../x"));
    }

    #[test]
    fn charts_expire_sooner_than_albums() {
        assert!(
            ttl_for("https://api.deezer.com/chart/0/tracks")
                < ttl_for("https://api.deezer.com/album/1")
        );
    }

    #[tokio::test]
    async fn a_disallowed_url_never_reaches_the_network() {
        let c = Cache::memory().unwrap();
        assert!(get(&reqwest::Client::new(), &c, "https://example.com/")
            .await
            .is_err());
    }
}
