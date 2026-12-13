//! Live checks of every link provider and of matching. Run with
//! `FROST_YTDLP=<path to yt-dlp> cargo test -p frost-core --test live_import -- --include-ignored`.

use frost_core::import::{self, ITrack};
use frost_core::library::Library;
use frost_core::search::SearchConfig;
use frost_core::{Engine, EngineOptions};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, OnceLock};

/// Built once on a plain thread and never dropped: the engine owns blocking clients whose
/// runtimes may not be dropped inside an async test.
fn engine() -> Arc<Engine> {
    static E: OnceLock<Arc<Engine>> = OnceLock::new();
    E.get_or_init(|| {
        std::thread::spawn(|| {
            let dir =
                std::env::temp_dir().join(format!("frost-live-import-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Arc::new(
                Engine::with_options(
                    &dir.join("cache.sqlite"),
                    EngineOptions {
                        config: SearchConfig::default(),
                        // live test: fetch the real yt-dlp into the temp data folder
                        provision: true,
                        data_dir: dir,
                    },
                )
                .unwrap(),
            )
        })
        .join()
        .unwrap()
    })
    .clone()
}

async fn one(url: &str) -> import::Parsed {
    let mut v = import::from_url(&engine(), url)
        .await
        .unwrap_or_else(|e| panic!("{url}: {e}"));
    v.remove(0)
}

#[tokio::test]
#[ignore = "talks to Deezer"]
async fn deezer_playlist_and_album() {
    let p = one("https://www.deezer.com/en/playlist/3155776842").await;
    assert_eq!(p.source, "deezer");
    assert!(p.tracks.len() >= 50, "{} tracks", p.tracks.len());
    assert!(p
        .tracks
        .iter()
        .all(|t| !t.title.is_empty() && !t.artist.is_empty() && t.dur > 0));
    assert!(p.tracks.iter().filter(|t| !t.isrc.is_empty()).count() > 40);
    let a = one("https://www.deezer.com/album/302127").await;
    assert_eq!(a.name, "Discovery");
    assert_eq!(a.tracks.len(), 14);
    assert!(a.art.starts_with("https://"));
}

#[tokio::test]
#[ignore = "talks to YouTube"]
async fn youtube_and_youtube_music_playlists_keep_video_ids() {
    for url in [
        "https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI",
        "https://music.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI",
    ] {
        let p = one(url).await;
        assert!(p.tracks.len() > 10, "{url}: {}", p.tracks.len());
        assert!(p.tracks.iter().all(|t| t.vid.len() == 11), "{url}");
        assert!(!p.name.is_empty());
    }
}

#[tokio::test]
#[ignore = "talks to SoundCloud and Bandcamp"]
async fn soundcloud_and_bandcamp_give_titles() {
    let s = one("https://soundcloud.com/chillhopdotcom/sets/chillhop-essentials-winter-2024").await;
    assert!(s.tracks.len() > 5, "{}", s.tracks.len());
    assert!(s.tracks.iter().all(|t| !t.title.is_empty() && t.dur > 0));
    let b = one("https://chillhop.bandcamp.com/album/chillhop-essentials-winter-2023").await;
    assert!(b.tracks.len() > 5);
    assert!(b
        .tracks
        .iter()
        .all(|t| !t.title.is_empty() && !t.artist.is_empty()));
}

#[tokio::test]
#[ignore = "talks to Spotify's oEmbed endpoint"]
async fn closed_services_explain_what_to_export() {
    let p = one("https://open.spotify.com/playlist/37i9dQZEVXbMDoHDwVN2tF").await;
    assert!(p.tracks.is_empty());
    assert!(p.help.contains("Playlist1.json"));
    assert!(!p.name.is_empty(), "oEmbed gives the playlist name");
    let a = one(
        "https://music.apple.com/us/playlist/top-100-global/pl.d25f5d1181894928af76c85c967f8f31",
    )
    .await;
    assert!(a.help.contains("Export Playlist"));
}

#[tokio::test]
#[ignore = "talks to the network"]
async fn a_playlist_file_served_on_the_web_is_read() {
    // archive.org serves a generated M3U of plain web addresses: read, and refused with the reason
    let e = import::from_url(
        &engine(),
        "https://archive.org/download/OTRR_Gunsmoke_Singles/OTRR_Gunsmoke_Singles_vbr.m3u",
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(e.contains("web link"), "{e}");
}

#[tokio::test]
#[ignore = "talks to YouTube"]
async fn matching_finds_the_song_and_refuses_nonsense() {
    let dir = std::env::temp_dir().join(format!("frost-live-match-{}", std::process::id()));
    let lib = Arc::new(Library::open(&dir.join("lib.sqlite"), dir.join("art")).unwrap());
    let tracks = vec![
        ITrack {
            title: "One More Time".into(),
            artist: "Daft Punk".into(),
            dur: 320_000,
            ..Default::default()
        },
        ITrack {
            title: "Bohemian Rhapsody".into(),
            artist: "Queen".into(),
            ..Default::default()
        },
        ITrack {
            title: "".into(),
            isrc: "GBDUW0000053".into(),
            ..Default::default()
        },
        ITrack {
            title: "zzqx vorpal flumbleglass".into(),
            artist: "nobody qwv".into(),
            dur: 61_000,
            ..Default::default()
        },
    ];
    let m = import::match_all(
        engine(),
        lib,
        tracks,
        Arc::new(AtomicBool::new(false)),
        Arc::new(|_, _| {}),
    )
    .await;
    for x in &m {
        println!(
            "{:?} {:.2} {:?} {}",
            x.status,
            x.confidence,
            x.track.as_ref().map(|t| &t.title),
            x.note
        );
    }
    assert_eq!(m[0].status, "stream");
    assert!(m[0].confidence >= import::MAYBE);
    assert_eq!(m[1].status, "stream");
    assert_eq!(m[2].want.title, "One More Time", "ISRC filled the title");
    assert_eq!(m[2].status, "stream");
    assert_eq!(m[3].status, "none", "never substitutes an unrelated track");
}
