use frost_core::audio::{default_breakers, Resolver};
use frost_core::cache::Cache;
use frost_core::stream;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;

const VID: &str = "dQw4w9WgXcQ";

fn binary() -> PathBuf {
    let from_env = std::env::var("FROST_YTDLP").ok().map(PathBuf::from);
    from_env.unwrap_or_else(|| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("src-tauri/binaries/yt-dlp-aarch64-apple-darwin")
    })
}

fn resolver() -> Arc<Resolver> {
    let bin = binary();
    assert!(bin.is_file(), "no yt-dlp at {}", bin.display());
    Arc::new(Resolver::new(
        Some(bin),
        Arc::new(Cache::memory().unwrap()),
        default_breakers(),
    ))
}

#[test]
#[ignore = "talks to YouTube"]
fn resolves_a_playable_audio_stream() {
    let r = resolver();
    let s = r.resolve(VID).expect("resolve");
    assert!(s.url.starts_with("https://"), "url: {}", s.url);
    assert!(
        s.mime == "audio/mp4" || s.mime == "audio/webm",
        "mime: {}",
        s.mime
    );
    assert!(s.dur > 60.0, "duration: {}", s.dur);
    assert!(s.abr > 32.0, "bitrate: {}", s.abr);
    let again = r.resolve(VID).expect("cached resolve");
    assert_eq!(again, s, "the second resolve must come from cache");
}

#[test]
#[ignore = "talks to YouTube"]
fn searches_youtube_without_a_shared_instance() {
    let rows = resolver()
        .search("blinding lights the weeknd", 8)
        .expect("search");
    assert!(rows.len() >= 5, "got {} rows", rows.len());
    assert!(rows.iter().all(|t| t.vid.len() == 11));
    assert!(rows.iter().all(|t| !t.title.is_empty()));
    assert!(
        rows.iter()
            .any(|t| t.artist.to_lowercase().contains("weeknd")),
        "no row by the artist: {:?}",
        rows.iter().map(|t| &t.artist).collect::<Vec<_>>()
    );
}

#[test]
#[ignore = "talks to YouTube"]
fn the_relay_serves_bytes_and_honours_range() {
    let server = stream::start(resolver(), std::env::temp_dir()).expect("server");
    let base = server.base();
    let http = reqwest::blocking::Client::new();

    let ping = http
        .get(format!("http://127.0.0.1:{}/ping", server.port))
        .send()
        .unwrap();
    assert!(ping.status().is_success());

    let mut full = http.get(format!("{base}/{VID}")).send().unwrap();
    assert_eq!(full.status().as_u16(), 200);
    assert_eq!(
        full.headers()
            .get("access-control-allow-origin")
            .map(|v| v.to_str().unwrap()),
        Some("*"),
        "without this header the analyser reads silence"
    );
    assert_eq!(
        full.headers()
            .get("accept-ranges")
            .map(|v| v.to_str().unwrap()),
        Some("bytes")
    );
    let ctype = full
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(ctype.starts_with("audio/"), "content-type: {ctype}");
    let total: usize = full
        .headers()
        .get("content-length")
        .unwrap()
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(total > 500_000, "only {total} bytes");
    let mut head = [0u8; 12];
    full.read_exact(&mut head).unwrap();
    assert_eq!(&head[4..8], b"ftyp", "not an MP4 container: {head:?}");

    let part = http
        .get(format!("{base}/{VID}"))
        .header("Range", "bytes=1000-1999")
        .send()
        .unwrap();
    assert_eq!(part.status().as_u16(), 206, "seeking needs 206");
    assert_eq!(
        part.headers()
            .get("content-range")
            .map(|v| v.to_str().unwrap()),
        Some(format!("bytes 1000-1999/{total}").as_str())
    );
    assert_eq!(part.bytes().unwrap().len(), 1000);

    for bad in [
        format!("http://127.0.0.1:{}/a/wrongtoken/{VID}", server.port),
        format!("{base}/short"),
        format!("{base}/../../etc/passwd"),
    ] {
        let r = http.get(&bad).send().unwrap();
        assert_eq!(r.status().as_u16(), 404, "{bad} should not route");
    }
}
