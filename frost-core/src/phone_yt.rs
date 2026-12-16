//! YouTube on phones, which can't run yt-dlp: rustypipe asks YouTube's own API from the device, as
//! yt-dlp does on a computer. Stream addresses are tied to the device's connection, like yt-dlp's.

use crate::audio::{mime_for, Stream};
use crate::model::Track;
use anyhow::{anyhow, Result};
use rustypipe::client::RustyPipe;
use rustypipe::model::{AudioFormat, VideoItem};
use rustypipe::param::StreamFilter;
use std::sync::OnceLock;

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
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Yt { rt, rp })
    })
    .as_ref()
    .map_err(|e| anyhow!("YouTube client: {e}"))
}

/// The audio of one video. M4A first: every phone's web view plays it; WebM only as a fallback.
pub fn stream(vid: &str) -> Result<Stream> {
    let y = yt()?;
    let p =
        y.rt.block_on(y.rp.query().player(vid))
            .map_err(|e| anyhow!("{e}"))?;
    let s = p
        .select_audio_stream(&StreamFilter::new().audio_formats([AudioFormat::M4a]))
        .or_else(|| p.select_audio_stream(&StreamFilter::new()))
        .ok_or_else(|| anyhow!("no audio stream"))?;
    Ok(Stream {
        url: s.url.clone(),
        mime: mime_for(if s.format == AudioFormat::M4a {
            "m4a"
        } else {
            "webm"
        })
        .to_string(),
        dur: p.details.duration as f64,
        abr: s.bitrate as f64 / 1000.0,
    })
}

pub fn search(query: &str, limit: usize) -> Result<Vec<Track>> {
    let y = yt()?;
    let r =
        y.rt.block_on(y.rp.query().search::<VideoItem, _>(query))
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
    // talks to YouTube: cargo test -p frost-core --features native-youtube -- --ignored phone_yt
    #[test]
    #[ignore]
    fn phone_yt_finds_and_streams_from_a_blocking_thread() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            tokio::task::spawn_blocking(|| {
                let found = super::search("rick astley never gonna give you up", 5).unwrap();
                assert!(!found.is_empty());
                let s = super::stream(&found[0].vid).unwrap();
                assert!(
                    s.url.starts_with("https://") && s.dur > 60.0 && s.abr > 32.0,
                    "{s:?}"
                );
                assert!(s.mime == "audio/mp4" || s.mime == "audio/webm");
                let r = reqwest::blocking::Client::new()
                    .get(&s.url)
                    .header("Range", "bytes=0-65535")
                    .send()
                    .unwrap();
                assert_eq!(r.status().as_u16(), 206);
            })
            .await
            .unwrap();
        });
    }
}
