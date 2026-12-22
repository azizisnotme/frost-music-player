//! YouTube on phones, which can't run yt-dlp: rustypipe asks YouTube's own API from the device, as
//! yt-dlp does on a computer. Stream addresses are tied to the device's connection, like yt-dlp's.

use crate::audio::{classify, mime_for, Failure, Stream};
use crate::model::Track;
use anyhow::{anyhow, Result};
use rustypipe::client::RustyPipe;
use rustypipe::model::VideoItem;
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

struct Yt {
    rt: tokio::runtime::Runtime,
    rp: RustyPipe,
}

/// The callers are plain threads (the resolver's lanes, spawn_blocking), so this has its own runtime.
fn yt() -> Result<&'static Yt> {
    static YT: OnceLock<std::result::Result<Yt, String>> = OnceLock::new();
    YT.get_or_init(|| {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        let rp = RustyPipe::builder()
            .no_storage()
            .no_reporter()
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Yt { rt, rp })
    })
    .as_ref()
    .map_err(|e| anyhow!("YouTube client: {e}"))
}

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
/// The client yt-dlp asks as by default (2026.12.12), with its number: whole songs, plain addresses.
const CLIENT: (&str, &str, &str) = ("VISIONOS", "1.02", "101");
/// Now and then YouTube serves a session only the first megabyte of each song; a new session cures it.
const SESSIONS: usize = 3;

fn http() -> &'static reqwest::blocking::Client {
    static HTTP: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .user_agent(UA)
            .connect_timeout(Duration::from_secs(6))
            .timeout(Duration::from_secs(12))
            .build()
            .unwrap_or_default()
    })
}

static SESSION: Mutex<Option<String>> = Mutex::new(None);

/// The anonymous session id a YouTube page hands every visitor; kept while it works.
fn session() -> Result<String> {
    let mut held = SESSION.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(s) = held.as_ref() {
        return Ok(s.clone());
    }
    let page = http()
        .get("https://music.youtube.com/")
        .header("Cookie", "SOCS=CAI")
        .send()
        .and_then(|r| r.text())
        .map_err(|e| anyhow!("network: {e}"))?;
    let id = session_in(&page).ok_or_else(|| anyhow!("no session on YouTube's page"))?;
    *held = Some(id.clone());
    Ok(id)
}

fn session_in(page: &str) -> Option<String> {
    let at = page.split_once("\"VISITOR_DATA\":")?.1.trim_start();
    let end = at.get(1..)?.find('"')? + 2;
    serde_json::from_str::<String>(&at[..end])
        .ok()
        .filter(|s| !s.is_empty())
}

/// Forgets `bad`, unless another thread already replaced it.
fn drop_session(bad: &str) {
    let mut held = SESSION.lock().unwrap_or_else(|p| p.into_inner());
    if held.as_deref() == Some(bad) {
        *held = None;
    }
}

/// The audio of one video. M4A first: every phone's web view plays it; WebM only as a fallback.
pub fn stream(vid: &str) -> Result<Stream> {
    let mut last = anyhow!("no audio stream");
    for _ in 0..SESSIONS {
        let id = session()?;
        let answer: Value = http()
            .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .header("X-Youtube-Client-Name", CLIENT.2)
            .header("X-Youtube-Client-Version", CLIENT.1)
            .header("X-Goog-Visitor-Id", &id)
            .header("Origin", "https://www.youtube.com")
            .json(&json!({
                "context": { "client": {
                    "clientName": CLIENT.0, "clientVersion": CLIENT.1, "userAgent": UA,
                    "deviceMake": "Apple", "deviceModel": "RealityDevice17,1",
                    "osName": "visionOS", "osVersion": "26.5.23O471",
                    "hl": "en", "timeZone": "UTC", "utcOffsetMinutes": 0,
                }},
                "videoId": vid,
                "contentCheckOk": true,
                "racyCheckOk": true,
            }))
            .send()
            .and_then(|r| r.json())
            .map_err(|e| anyhow!("network: {e}"))?;
        match pick(&answer) {
            Ok((s, size)) if serves_whole(&s.url, size) => return Ok(s),
            // reads as "this upload can't play", so Frost looks for another upload of the recording
            Ok(_) => {
                last = anyhow!("no audio stream: YouTube serves only the start of this upload here")
            }
            Err(e) if classify(&e.to_string()) == Failure::SignIn => last = e,
            Err(e) => return Err(e),
        }
        drop_session(&id);
    }
    Err(last)
}

/// The best audio in YouTube's answer, with its size in bytes; the error is YouTube's own reason.
fn pick(answer: &Value) -> Result<(Stream, u64)> {
    let state = &answer["playabilityStatus"];
    let status = state["status"].as_str().unwrap_or("no answer");
    if status != "OK" {
        let kind = if status == "UNPLAYABLE" {
            "Video unavailable"
        } else {
            status
        };
        return Err(anyhow!(
            "{kind}: {}",
            state["reason"].as_str().unwrap_or("no reason given")
        ));
    }
    let num = |v: &Value| {
        v.as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .or(v.as_f64())
            .unwrap_or(0.0)
    };
    let (f, m4a) = answer["streamingData"]["adaptiveFormats"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|f| {
            f["url"].is_string() && f["isDrc"] != true && f["audioTrack"]["audioIsDefault"] != false
        })
        .filter_map(|f| {
            let mime = f["mimeType"].as_str()?;
            mime.starts_with("audio/")
                .then(|| (f, mime.starts_with("audio/mp4")))
        })
        .max_by_key(|(f, m4a)| (*m4a, num(&f["bitrate"]) as u64))
        .ok_or_else(|| anyhow!("no audio stream"))?;
    Ok((
        Stream {
            url: f["url"].as_str().unwrap_or_default().to_string(),
            mime: mime_for(if m4a { "m4a" } else { "webm" }).to_string(),
            dur: num(&f["approxDurationMs"]) / 1000.0,
            abr: num(&f["bitrate"]) / 1000.0,
        },
        num(&f["contentLength"]) as u64,
    ))
}

/// YouTube can hand out an address and then refuse everything after the first megabyte, so the song would
/// start and stall. Asking for the last byte tells at once. Only a refusal counts: no answer
/// says nothing about the upload.
fn serves_whole(url: &str, size: u64) -> bool {
    if size < 2 || !crate::stream::is_media_host(url) {
        return true;
    }
    let last = size - 1;
    http()
        .get(url)
        .header("Range", format!("bytes={last}-{last}"))
        .send()
        .map_or(true, |r| r.status().as_u16() != 403)
}

pub fn search(query: &str, limit: usize) -> Result<Vec<Track>> {
    let y = yt()?;
    let r =
        y.rt.block_on(
            y.rp.query()
                .visitor_data(session()?)
                .search::<VideoItem, _>(query),
        )
        .map_err(|e| anyhow!("{e}"))?;
    Ok(r.items
        .items
        .into_iter()
        .filter(|v| !v.is_live && !v.is_short && crate::audio::valid_id(&v.id))
        .take(limit)
        .map(|v| Track {
            thumb: format!("https://i.ytimg.com/vi/{}/mqdefault.jpg", v.id),
            dur: u64::from(v.duration.unwrap_or(0)) * 1000,
            artist: v.channel.map(|c| c.name).unwrap_or_default(),
            title: v.name,
            vid: v.id,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_session_id_is_read_from_the_page() {
        let page = r#"ytcfg.set({"A":1,"VISITOR_DATA":"CgtX\u003d\u003d","B":2})"#;
        assert_eq!(session_in(page).as_deref(), Some("CgtX=="));
        assert_eq!(session_in("\"VISITOR_DATA\":\"\""), None);
        assert_eq!(session_in("\"VISITOR_DATA\":"), None);
        assert_eq!(session_in("<html>"), None);
    }

    #[test]
    fn the_best_original_m4a_is_picked() {
        let f = |mime: &str, rate: u64, extra: Value| {
            let mut v = json!({"url": format!("https://x/{rate}"), "mimeType": mime, "bitrate": rate,
                "contentLength": "4250167", "approxDurationMs": "262000"});
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            v
        };
        let a = json!({"playabilityStatus": {"status": "OK"}, "streamingData": {"adaptiveFormats": [
            f("video/mp4", 900000, json!({})),
            f("audio/webm; codecs=\"opus\"", 160000, json!({})),
            f("audio/mp4; codecs=\"mp4a.40.5\"", 48000, json!({})),
            f("audio/mp4; codecs=\"mp4a.40.2\"", 129000, json!({"audioTrack": {"audioIsDefault": true}})),
            f("audio/mp4; codecs=\"mp4a.40.2\"", 130000, json!({"isDrc": true})),
            f("audio/mp4; codecs=\"mp4a.40.2\"", 131000, json!({"audioTrack": {"audioIsDefault": false}})),
        ]}});
        let (s, size) = pick(&a).unwrap();
        assert_eq!((s.url.as_str(), size), ("https://x/129000", 4250167));
        assert_eq!((s.mime.as_str(), s.dur, s.abr), ("audio/mp4", 262.0, 129.0));
    }

    #[test]
    fn a_refusal_keeps_its_reason() {
        let why = |status: &str, reason: &str| {
            let a = json!({"playabilityStatus": {"status": status, "reason": reason}});
            classify(&pick(&a).unwrap_err().to_string())
        };
        assert_eq!(
            why("LOGIN_REQUIRED", "Sign in to confirm you're not a bot"),
            Failure::SignIn
        );
        assert_eq!(
            why("LOGIN_REQUIRED", "This video is private"),
            Failure::Private
        );
        assert_eq!(
            why("LOGIN_REQUIRED", "Sign in to confirm your age"),
            Failure::AgeRestricted
        );
        assert_eq!(
            why("UNPLAYABLE", "The uploader has not made this available"),
            Failure::Blocked
        );
        assert_eq!(why("ERROR", "Video unavailable"), Failure::Blocked);
        assert_eq!(
            classify(&pick(&json!({})).unwrap_err().to_string()),
            Failure::Extraction
        );
    }

    // talks to YouTube: cargo test -p frost-core --features native-youtube -- --ignored phone_yt
    #[test]
    #[ignore]
    fn phone_yt_finds_and_streams_whole_songs() {
        let found = search("rick astley never gonna give you up", 5).unwrap();
        assert!(!found.is_empty());
        let vids = [
            "4NRXx6U8ABQ",
            "fJ9rUzIMcZQ",
            "JGwWNGJdvx8",
            "Zi_XLOBDo_Y",
            "hTWKbfoikeg",
            "plnfIj7dkJE",
            "K0HSD_i2DvA",
        ];
        for vid in vids.into_iter().chain([found[0].vid.as_str()]) {
            let s = stream(vid).unwrap_or_else(|e| panic!("{vid}: {e}"));
            assert!(
                s.dur > 60.0 && s.abr > 32.0 && s.mime == "audio/mp4",
                "{s:?}"
            );
            // the way the relay fetches it, past the first megabyte
            let r = reqwest::blocking::Client::new()
                .get(&s.url)
                .header("Range", "bytes=1500000-1500099")
                .send()
                .unwrap();
            assert_eq!(r.status().as_u16(), 206, "{vid}");
        }
    }
}
