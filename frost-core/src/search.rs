use crate::audio::Resolver;
use crate::breaker::Breakers;
use crate::cache::Cache;
use crate::model::Track;
use anyhow::{anyhow, Result};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

const SEARCH_TTL: i64 = 300;

#[derive(Clone)]
pub struct SearchConfig {
    pub piped: Vec<String>,
    pub api_key: Option<String>,
}

impl Default for SearchConfig {
    fn default() -> Self {
        SearchConfig {
            piped: vec![
                "https://api.piped.private.coffee".into(),
                "https://pipedapi.kavin.rocks".into(),
                "https://pipedapi.leptons.xyz".into(),
            ],
            api_key: None,
        }
    }
}

pub struct SearchEngine {
    http: reqwest::Client,
    cache: Arc<Cache>,
    breakers: Arc<Breakers>,
    config: SearchConfig,
    local: Option<Arc<Resolver>>,
}

impl SearchEngine {
    pub fn new(
        http: reqwest::Client,
        cache: Arc<Cache>,
        breakers: Arc<Breakers>,
        config: SearchConfig,
    ) -> Self {
        SearchEngine {
            http,
            cache,
            breakers,
            config,
            local: None,
        }
    }

    pub fn with_local(&mut self, resolver: Arc<Resolver>) {
        self.local = Some(resolver);
    }

    pub async fn search(&self, query: &str) -> Result<Vec<Track>> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(vec![]);
        }
        let ckey = format!("search:{}", q.to_lowercase());
        if let Some(hit) = self.cache.get(&ckey, SEARCH_TTL) {
            if let Ok(tracks) = serde_json::from_str::<Vec<Track>>(&hit) {
                return Ok(tracks);
            }
        }

        // Two sources at once. The Piped mirror lists YouTube Music's song entries, but it searches
        // from the mirror's country, so some of its songs are blocked here. yt-dlp searches YouTube
        // from this connection, so its results are what plays here. Merged, then ordered.
        let (remote, local) = tokio::join!(self.remote(q), self.local_search(q));
        let mut rows = local.as_ref().map(|v| v.clone()).unwrap_or_default();
        rows.extend(remote.as_ref().map(|v| v.clone()).unwrap_or_default());
        if rows.is_empty() {
            return Err(match (remote, local) {
                (Err(e), _) | (_, Err(e)) => e,
                _ => anyhow!("no results"),
            });
        }
        let rows = crate::matching::order_results(q, rows);
        self.store(&ckey, &rows);
        Ok(rows)
    }

    async fn local_search(&self, q: &str) -> Result<Vec<Track>> {
        let Some(local) = self.local.clone() else {
            return Ok(vec![]);
        };
        if !local.available() {
            return Ok(vec![]);
        }
        let want = q.to_string();
        match tokio::time::timeout(
            Duration::from_secs(8),
            tokio::task::spawn_blocking(move || local.search(&want, 20)),
        )
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => Err(anyhow!("search task failed: {e}")),
            Err(_) => Err(anyhow!("YouTube search timed out")),
        }
    }

    /// The YouTube Data API when a key is configured, else the first Piped mirror that answers.
    async fn remote(&self, q: &str) -> Result<Vec<Track>> {
        let mut last_err: Option<anyhow::Error> = None;

        if let Some(key) = self.config.api_key.clone() {
            if self.breakers.ready("ytapi") {
                match self.via_ytapi(q, &key).await {
                    Ok(rows) if !rows.is_empty() => {
                        self.breakers.succeeded("ytapi");
                        return Ok(rows);
                    }
                    Ok(_) => {}
                    Err(e) => {
                        self.breakers.failed("ytapi");
                        last_err = Some(e);
                    }
                }
            }
        }

        for base in self.config.piped.clone() {
            if !self.breakers.ready(&base) {
                continue;
            }
            match self.via_piped(&base, q).await {
                Ok(rows) if !rows.is_empty() => {
                    self.breakers.succeeded(&base);
                    return Ok(rows);
                }
                Ok(_) => {
                    self.breakers.failed(&base);
                }
                Err(e) => {
                    self.breakers.failed(&base);
                    last_err = Some(e);
                }
            }
        }

        Err(last_err.unwrap_or_else(|| anyhow!("no search mirror reachable")))
    }

    fn store(&self, ckey: &str, rows: &[Track]) {
        if let Ok(js) = serde_json::to_string(rows) {
            self.cache.put(ckey, &js);
        }
    }

    async fn get_json(&self, url: &str, timeout: Duration) -> Result<Value> {
        let resp = self.http.get(url).timeout(timeout).send().await?;
        if !resp.status().is_success() {
            return Err(anyhow!("http {}", resp.status().as_u16()));
        }
        Ok(resp.json::<Value>().await?)
    }

    async fn via_piped(&self, base: &str, q: &str) -> Result<Vec<Track>> {
        let base = base.trim_end_matches('/');
        for filter in ["music_songs", "videos"] {
            let url = format!("{}/search?q={}&filter={}", base, urlencode(q), filter);
            if let Ok(v) = self.get_json(&url, Duration::from_millis(5000)).await {
                let rows = parse_piped(&v);
                if !rows.is_empty() {
                    return Ok(rows);
                }
            }
        }
        Ok(vec![])
    }

    async fn via_ytapi(&self, q: &str, key: &str) -> Result<Vec<Track>> {
        let su = format!(
            "https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoCategoryId=10&videoEmbeddable=true&maxResults=30&q={}&key={}",
            urlencode(q),
            urlencode(key)
        );
        let sv = self.get_json(&su, Duration::from_millis(7000)).await?;
        let mut rows = parse_ytapi_search(&sv);
        let ids: Vec<String> = rows.iter().map(|t| t.vid.clone()).collect();
        if !ids.is_empty() {
            let vu = format!(
                "https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id={}&key={}",
                ids.join(","),
                urlencode(key)
            );
            if let Ok(vv) = self.get_json(&vu, Duration::from_millis(7000)).await {
                let durs = parse_ytapi_durations(&vv);
                for t in rows.iter_mut() {
                    if let Some(ms) = durs.get(&t.vid) {
                        t.dur = *ms;
                    }
                }
            }
        }
        Ok(rows)
    }
}

fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn vid_from_url(url: &str) -> Option<String> {
    let after = url.split("watch?v=").nth(1)?;
    let id: String = after.chars().take_while(|c| *c != '&').collect();
    if id.is_empty() {
        None
    } else {
        Some(id)
    }
}

fn ytimg(id: &str) -> String {
    format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", id)
}

pub fn parse_piped(v: &Value) -> Vec<Track> {
    let items = v
        .get("items")
        .and_then(|x| x.as_array())
        .or_else(|| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for it in items {
        if let Some(t) = it.get("type").and_then(|x| x.as_str()) {
            if t != "stream" {
                continue;
            }
        }
        let vid = match it
            .get("url")
            .and_then(|x| x.as_str())
            .and_then(vid_from_url)
        {
            Some(v) => v,
            None => continue,
        };
        let secs = it.get("duration").and_then(|x| x.as_i64()).unwrap_or(0);
        if secs < 0 {
            continue;
        }
        let thumb = it
            .get("thumbnail")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ytimg(&vid));
        out.push(Track {
            vid,
            title: it
                .get("title")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            artist: it
                .get("uploaderName")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string(),
            dur: (secs as u64) * 1000,
            thumb,
        });
    }
    out
}

pub fn parse_ytapi_search(v: &Value) -> Vec<Track> {
    let items = v
        .get("items")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for it in items {
        let vid = it
            .get("id")
            .and_then(|x| x.get("videoId"))
            .and_then(|x| x.as_str())
            .unwrap_or("");
        if vid.is_empty() {
            continue;
        }
        let sn = it.get("snippet");
        let title = sn
            .and_then(|s| s.get("title"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        let artist = sn
            .and_then(|s| s.get("channelTitle"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        out.push(Track {
            vid: vid.to_string(),
            title,
            artist,
            dur: 0,
            thumb: ytimg(vid),
        });
    }
    out
}

pub fn parse_ytapi_durations(v: &Value) -> std::collections::HashMap<String, u64> {
    let mut map = std::collections::HashMap::new();
    if let Some(items) = v.get("items").and_then(|x| x.as_array()) {
        for it in items {
            let id = it.get("id").and_then(|x| x.as_str()).unwrap_or("");
            let iso = it
                .get("contentDetails")
                .and_then(|c| c.get("duration"))
                .and_then(|x| x.as_str())
                .unwrap_or("");
            if !id.is_empty() {
                map.insert(id.to_string(), parse_iso8601_duration(iso));
            }
        }
    }
    map
}

pub fn parse_iso8601_duration(s: &str) -> u64 {
    let s = match s.strip_prefix("PT") {
        Some(r) => r,
        None => return 0,
    };
    let mut total: u64 = 0;
    let mut num = String::new();
    for c in s.chars() {
        if c.is_ascii_digit() {
            num.push(c);
        } else {
            let n: u64 = num.parse().unwrap_or(0);
            num.clear();
            match c {
                'H' => total += n * 3600,
                'M' => total += n * 60,
                'S' => total += n,
                _ => {}
            }
        }
    }
    total * 1000
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn piped_shape_maps_to_tracks() {
        let v: Value = serde_json::from_str(
            r#"{"items":[
                {"type":"stream","url":"/watch?v=abc123&t=1","title":"Song A","uploaderName":"Artist A","duration":212,"thumbnail":"http://t/a.jpg"},
                {"type":"stream","url":"/watch?v=live","title":"Live","uploaderName":"X","duration":-1,"thumbnail":""},
                {"type":"channel","url":"/channel/zzz","title":"not a song"},
                {"type":"stream","url":"/watch?v=def","title":"Song B","uploaderName":"Artist B","duration":180}
            ]}"#,
        )
        .unwrap();
        let rows = parse_piped(&v);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].vid, "abc123");
        assert_eq!(rows[0].dur, 212_000);
        assert_eq!(rows[0].thumb, "http://t/a.jpg");
        assert_eq!(rows[1].vid, "def");
        assert_eq!(rows[1].thumb, "https://i.ytimg.com/vi/def/mqdefault.jpg");
    }

    #[test]
    fn iso8601_durations() {
        assert_eq!(parse_iso8601_duration("PT3M32S"), 212_000);
        assert_eq!(parse_iso8601_duration("PT1H2M3S"), 3_723_000);
        assert_eq!(parse_iso8601_duration("PT45S"), 45_000);
        assert_eq!(parse_iso8601_duration(""), 0);
    }

    #[test]
    fn ytapi_search_and_durations_join() {
        let sv: Value = serde_json::from_str(
            r#"{"items":[{"id":{"videoId":"xyz"},"snippet":{"title":"T","channelTitle":"C"}}]}"#,
        )
        .unwrap();
        let mut rows = parse_ytapi_search(&sv);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].vid, "xyz");
        let vv: Value = serde_json::from_str(
            r#"{"items":[{"id":"xyz","contentDetails":{"duration":"PT4M1S"}}]}"#,
        )
        .unwrap();
        let durs = parse_ytapi_durations(&vv);
        rows[0].dur = *durs.get("xyz").unwrap();
        assert_eq!(rows[0].dur, 241_000);
    }
}
