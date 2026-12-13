use crate::audio::{valid_id, Resolver};
use crate::blob::Blobs;
use anyhow::{anyhow, Result};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

const MAX_INFLIGHT: usize = 96;
const HEADS: usize = 8;
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";

pub struct AudioServer {
    pub port: u16,
    pub token: String,
}

impl AudioServer {
    pub fn base(&self) -> String {
        format!("http://127.0.0.1:{}/a/{}", self.port, self.token)
    }
}

fn token() -> String {
    let mut out = String::with_capacity(32);
    for _ in 0..2 {
        let mut h = RandomState::new().build_hasher();
        h.write_usize(std::process::id() as usize);
        h.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
        );
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}

pub fn start(resolver: Arc<Resolver>, dir: PathBuf) -> Result<Arc<AudioServer>> {
    let server = Server::http("127.0.0.1:0").map_err(|e| anyhow!("audio server: {e}"))?;
    let port = server
        .server_addr()
        .to_ip()
        .ok_or_else(|| anyhow!("audio server has no port"))?
        .port();
    let http = reqwest::blocking::Client::builder()
        .user_agent(UA)
        .connect_timeout(Duration::from_secs(8))
        .timeout(None)
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()?;
    let me = Arc::new(AudioServer {
        port,
        token: token(),
    });
    let blobs = Blobs::new(dir.join("audio"), resolver.clone(), http);
    let inflight = Arc::new(AtomicUsize::new(0));
    let out = me.clone();
    std::thread::spawn(move || {
        while let Ok(rq) = server.recv() {
            if inflight.load(Ordering::Relaxed) >= MAX_INFLIGHT {
                crate::log::line("relay", "503 busy");
                reply(rq, 503, "busy");
                continue;
            }
            inflight.fetch_add(1, Ordering::Relaxed);
            let resolver = resolver.clone();
            let blobs = blobs.clone();
            let me = me.clone();
            let n = inflight.clone();
            std::thread::spawn(move || {
                handle(rq, &resolver, &blobs, &me);
                n.fetch_sub(1, Ordering::Relaxed);
            });
        }
    });
    Ok(out)
}

fn head(name: &str, value: &str) -> Option<Header> {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).ok()
}

fn cors() -> Vec<Header> {
    [
        ("Access-Control-Allow-Origin", "*"),
        ("Access-Control-Allow-Headers", "Range"),
        (
            "Access-Control-Expose-Headers",
            "Content-Range, Content-Length, Accept-Ranges",
        ),
        ("Cache-Control", "no-store"),
    ]
    .iter()
    .filter_map(|(n, v)| head(n, v))
    .collect()
}

fn media_headers() -> Vec<Header> {
    [
        ("Access-Control-Allow-Origin", "*"),
        ("Access-Control-Allow-Headers", "Range"),
        (
            "Access-Control-Expose-Headers",
            "Content-Range, Content-Length, Accept-Ranges",
        ),
        ("Cache-Control", "private, max-age=86400"),
        ("Accept-Ranges", "bytes"),
    ]
    .iter()
    .filter_map(|(n, v)| head(n, v))
    .collect()
}

fn reply(rq: Request, code: u16, text: &str) {
    let mut hs = cors();
    if let Some(h) = head("Content-Type", "text/plain; charset=utf-8") {
        hs.push(h);
    }
    let body = text.as_bytes().to_vec();
    let len = body.len();
    let _ = rq.respond(Response::new(
        StatusCode(code),
        hs,
        io::Cursor::new(body),
        Some(len),
        None,
    ));
}

fn asked_for(rq: &Request, name: &'static str) -> Option<String> {
    rq.headers()
        .iter()
        .find(|h| h.field.equiv(name))
        .map(|h| h.value.as_str().to_string())
}

pub fn is_media_host(url: &str) -> bool {
    let Some(rest) = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
    else {
        return false;
    };
    let host = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('@')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    [
        ".googlevideo.com",
        ".youtube.com",
        ".ytimg.com",
        ".googleusercontent.com",
    ]
    .iter()
    .any(|s| host.ends_with(s))
        || host == "youtube.com"
}

fn unpercent(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn route<'a>(url: &'a str, token: &str) -> Option<&'a str> {
    let path = url.split('?').next().unwrap_or("");
    let rest = path.strip_prefix("/a/")?;
    let (got, vid) = rest.split_once('/')?;
    if got.len() != token.len() || got != token {
        return None;
    }
    valid_id(vid).then_some(vid)
}

fn span(header: Option<&str>, total: u64) -> Option<(u64, u64)> {
    let raw = header?.trim().strip_prefix("bytes=")?;
    let (a, b) = raw.split(',').next()?.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    let (start, end) = if a.is_empty() {
        let back: u64 = b.parse().ok()?;
        (total.saturating_sub(back.min(total)), total)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() {
            total
        } else {
            b.parse::<u64>().ok()?.saturating_add(1).min(total)
        };
        (start, end)
    };
    (start < total && start < end).then_some((start, end))
}

fn lane_of(url: &str, token: &str) -> Option<Vec<String>> {
    let (path, query) = url.split_once('?')?;
    let rest = path.strip_prefix("/a/")?;
    let (got, tail) = rest.split_once('/')?;
    if got.len() != token.len() || got != token || tail != "pre" {
        return None;
    }
    let ids = query
        .split('&')
        .find_map(|kv| kv.strip_prefix("ids="))?
        .split(',')
        .filter(|v| valid_id(v))
        .take(24)
        .map(str::to_string)
        .collect();
    Some(ids)
}

fn handle(rq: Request, resolver: &Arc<Resolver>, blobs: &Arc<Blobs>, me: &AudioServer) {
    if *rq.method() == Method::Options {
        let _ = rq.respond(Response::new(
            StatusCode(204),
            cors(),
            io::empty(),
            Some(0),
            None,
        ));
        return;
    }
    let url = rq.url().to_string();
    if url.split('?').next() == Some("/ping") {
        reply(rq, 200, "ok");
        return;
    }
    if let Some(rest) = url.strip_prefix("/log?m=") {
        let msg: String = unpercent(rest).chars().take(400).collect();
        crate::log::line("page", &msg);
        reply(rq, 200, "ok");
        return;
    }
    if let Some(mut ids) = lane_of(&url, &me.token) {
        ids.retain(|v| blobs.facts(v).is_none());
        let urgent = url.contains("u=1");
        resolver.prefetch(&ids, urgent);
        for v in ids.iter().take(if urgent { ids.len() } else { HEADS }) {
            blobs.prime(v);
        }
        reply(rq, 200, "ok");
        return;
    }
    let Some(vid) = route(&url, &me.token) else {
        crate::log::line("relay", &format!("404 {}", url));
        reply(rq, 404, "not found");
        return;
    };
    if url.contains("warm=1") {
        blobs.warm(vid);
        reply(rq, 200, "ok");
        return;
    }
    let range = asked_for(&rq, "Range");
    if url.contains("meta=1") {
        let (dur, mime) = match blobs.facts(vid) {
            Some(f) => (f.dur, f.mime),
            None => match resolver.resolve(vid) {
                Ok(s) => (s.dur, s.mime),
                Err(e) => {
                    crate::log::line("relay", &format!("{vid} resolve FAILED: {e}"));
                    reply(rq, 502, &format!("resolve failed: {e}"));
                    return;
                }
            },
        };
        let body = format!("{{\"dur\":{dur},\"mime\":\"{mime}\"}}");
        let mut hs = cors();
        if let Some(h) = head("Content-Type", "application/json") {
            hs.push(h);
        }
        let bytes = body.into_bytes();
        let len = bytes.len();
        let _ = rq.respond(Response::new(
            StatusCode(200),
            hs,
            io::Cursor::new(bytes),
            Some(len),
            None,
        ));
        return;
    }

    let blob = blobs.open(vid);
    let total = match blob.total() {
        Ok(t) => t,
        Err(e) => {
            crate::log::line("relay", &format!("{vid} blob FAILED: {e}"));
            reply(rq, 502, &format!("upstream failed: {e}"));
            return;
        }
    };
    let asked = span(range.as_deref(), total);
    let (start, end) = asked.unwrap_or((0, total));
    let reader = match blob.reader(start, end) {
        Ok(r) => r,
        Err(e) => {
            reply(rq, 502, &format!("cache failed: {e}"));
            return;
        }
    };
    let code = if asked.is_some() { 206 } else { 200 };
    crate::log::line(
        "relay",
        &format!(
            "{vid} {} range={:?} -> {} {}-{}/{}",
            rq.method(),
            range.as_deref().unwrap_or("-"),
            code,
            start,
            end - 1,
            total
        ),
    );
    let mut hs = media_headers();
    if let Some(h) = head("Content-Type", &blob.mime()) {
        hs.push(h);
    }
    if asked.is_some() {
        if let Some(h) = head(
            "Content-Range",
            &format!("bytes {}-{}/{}", start, end - 1, total),
        ) {
            hs.push(h);
        }
    }
    let _ = rq.respond(
        Response::new(
            StatusCode(code),
            hs,
            reader,
            Some((end - start) as usize),
            None,
        )
        .with_chunked_threshold(usize::MAX),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_is_long_and_not_reused() {
        let a = token();
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, token());
    }

    #[test]
    fn only_a_matching_token_and_real_id_route() {
        let t = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            route(&format!("/a/{t}/dQw4w9WgXcQ"), t),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            route(&format!("/a/{t}/dQw4w9WgXcQ?x=1"), t),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(route("/a/wrongtoken/dQw4w9WgXcQ", t), None);
        assert_eq!(route(&format!("/a/{t}/short"), t), None);
        assert_eq!(route(&format!("/a/{t}/../../etc/passwd"), t), None);
        assert_eq!(route(&format!("/{t}/dQw4w9WgXcQ"), t), None);
        assert_eq!(route("/ping", t), None);
    }

    #[test]
    fn the_relay_only_fetches_youtube_media_hosts() {
        assert!(is_media_host(
            "https://rr3---sn-2oi5h5-5j.googlevideo.com/videoplayback?a=1"
        ));
        assert!(is_media_host("https://www.youtube.com/watch?v=x"));
        assert!(!is_media_host("https://evil.com/x"));
        assert!(!is_media_host("https://googlevideo.com.evil.com/x"));
        assert!(!is_media_host("https://evil.com/?r=googlevideo.com"));
        assert!(!is_media_host("https://evil.com@googlevideo.com.x/y"));
        assert!(!is_media_host("file:///etc/passwd"));
        assert!(!is_media_host("http://127.0.0.1:8080/admin"));
    }

    #[test]
    fn a_host_with_credentials_is_read_from_the_real_host_part() {
        assert!(is_media_host("https://user@rr1.googlevideo.com/x"));
        assert!(!is_media_host("https://rr1.googlevideo.com@evil.com/x"));
    }

    #[test]
    fn a_prefetch_list_needs_the_token_and_keeps_only_real_ids() {
        let t = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            lane_of(
                &format!("/a/{t}/pre?ids=dQw4w9WgXcQ,bad,U753AZvtQeM&u=1"),
                t
            ),
            Some(vec!["dQw4w9WgXcQ".to_string(), "U753AZvtQeM".to_string()])
        );
        assert_eq!(lane_of("/a/wrong/pre?ids=dQw4w9WgXcQ", t), None);
        assert_eq!(lane_of(&format!("/a/{t}/dQw4w9WgXcQ?ids=x"), t), None);
        assert_eq!(lane_of(&format!("/a/{t}/pre"), t), None);
        let many = vec!["dQw4w9WgXcQ"; 40].join(",");
        assert_eq!(
            lane_of(&format!("/a/{t}/pre?ids={many}"), t).map(|v| v.len()),
            Some(24)
        );
    }

    #[test]
    fn a_range_header_turns_into_a_byte_span() {
        assert_eq!(span(Some("bytes=0-"), 100), Some((0, 100)));
        assert_eq!(span(Some("bytes=10-19"), 100), Some((10, 20)));
        assert_eq!(span(Some("bytes=0-1"), 100), Some((0, 2)));
        assert_eq!(span(Some("bytes=90-500"), 100), Some((90, 100)));
        assert_eq!(span(Some("bytes=-20"), 100), Some((80, 100)));
        assert_eq!(span(Some("bytes=0-0"), 100), Some((0, 1)));
        assert_eq!(span(Some("bytes=100-"), 100), None);
        assert_eq!(span(Some("bytes=50-49"), 100), None);
        assert_eq!(span(Some("items=0-9"), 100), None);
        assert_eq!(span(Some("bytes=abc-"), 100), None);
        assert_eq!(span(None, 100), None);
    }

    #[test]
    fn media_responses_are_cacheable_and_seekable() {
        let hs = media_headers();
        let got = |n: &'static str| {
            hs.iter()
                .find(|h| h.field.equiv(n))
                .map(|h| h.value.as_str().to_string())
        };
        assert_eq!(got("Accept-Ranges").as_deref(), Some("bytes"));
        assert_eq!(
            got("Cache-Control").as_deref(),
            Some("private, max-age=86400")
        );
    }

    #[test]
    fn the_base_url_carries_the_token() {
        let s = AudioServer {
            port: 1234,
            token: "abc".into(),
        };
        assert_eq!(s.base(), "http://127.0.0.1:1234/a/abc");
    }
}
