//! Live check of search, matching and replacement against YouTube, for a spread of songs.
//! Needs a data folder holding Frost's yt-dlp (`<dir>/bin/yt-dlp/yt-dlp.exe`) in FROST_DATA:
//!   FROST_DATA=... cargo test -p frost-core --test live_catalog -- --include-ignored --nocapture
//! For each song: search as a user would, verify the top result really streams (the first bytes are
//! an audio container), then pretend that upload died and check which replacement is chosen.

use frost_core::matching::want_of;
use frost_core::search::SearchConfig;
use frost_core::{Engine, EngineOptions};
use std::path::PathBuf;
use std::time::Instant;

fn engine() -> Engine {
    let dir = PathBuf::from(std::env::var("FROST_DATA").expect("set FROST_DATA"));
    Engine::with_options(
        &dir.join("cache.sqlite"),
        EngineOptions {
            config: SearchConfig::default(),
            provision: false,
            data_dir: dir,
        },
    )
    .unwrap()
}

/// The first 64 KB of the stream: an MP4 (ftyp) or WebM (EBML) header means real audio arrived.
async fn streams(e: &Engine, vid: &str) -> Result<String, String> {
    let s = e.resolve_audio(vid).await.map_err(|x| x.to_string())?;
    let r = e
        .http
        .get(&s.url)
        .header("Range", "bytes=0-65535")
        .send()
        .await
        .map_err(|x| x.to_string())?;
    let b = r.bytes().await.map_err(|x| x.to_string())?;
    let kind = if b.len() > 8 && &b[4..8] == b"ftyp" {
        "mp4"
    } else if b.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        "webm"
    } else {
        return Err(format!("not audio ({} bytes)", b.len()));
    };
    Ok(format!("{kind}, {} KB received", b.len() / 1024))
}

#[test]
#[ignore = "talks to YouTube"]
fn songs_are_found_streamed_and_replaced_correctly() {
    // the engine owns blocking pieces (the relay, yt-dlp): built and dropped outside the runtime
    let e = engine();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(run(&e));
}

async fn run(e: &Engine) {
    // first, while nothing is cached: the cold first play of a blocked song
    // the real case: Numb's YouTube Music upload is blocked here
    let want = want_of("Numb", "Linkin Park", 188_000);
    let t = Instant::now();
    let first = e.try_resolve("5qZQEq_C3vc").await.err();
    let d = e.discover(&want, "5qZQEq_C3vc").await;
    let c = d.chosen.clone().expect("a replacement for Numb");
    println!(
        "## blocked original 5qZQEq_C3vc: {:?}\n   first play: replaced by {} | {} [{}] {}% in {} ms",
        first.map(|f| f.0), c.title, c.artist, c.vid, c.confidence, t.elapsed().as_millis()
    );
    let t = Instant::now();
    e.resolve_audio(&c.vid).await.unwrap();
    println!(
        "   second play (stored replacement): {} ms",
        t.elapsed().as_millis()
    );

    let songs = [
        ("Linkin Park", "Numb"),
        ("Linkin Park", "In the End"),
        ("Linkin Park", "Faint"),
        ("Queen", "Bohemian Rhapsody"),
        ("Sabrina Carpenter", "Espresso"),
        ("LiSA", "紅蓮華"),
        ("Mark Ronson feat. Bruno Mars", "Uptown Funk"),
        ("Queen", "Don't Stop Me Now"),
        ("Jeff Buckley", "Hallelujah"),
        ("TLC", "Creep"),
        ("Radiohead", "Creep"),
    ];
    for (artist, title) in songs {
        let t0 = Instant::now();
        let rows = e
            .search_tracks(&format!("{artist} {title}"))
            .await
            .unwrap_or_default();
        let sms = t0.elapsed().as_millis();
        let Some(top) = rows.first().cloned() else {
            println!("## {artist} — {title}: NO RESULTS ({sms} ms)");
            continue;
        };
        let t1 = Instant::now();
        let st = streams(e, &top.vid).await;
        println!(
            "## {artist} — {title}\n   search {sms} ms, {} rows; top: {} | {} | {} s [{}]\n   streams: {:?} ({} ms)",
            rows.len(), top.title, top.artist, top.dur / 1000, top.vid, st, t1.elapsed().as_millis()
        );
        // the replacement path: this upload "died"; which other upload is the same recording?
        let want = want_of(title, artist, top.dur);
        let t2 = Instant::now();
        let d = e.discover(&want, &top.vid).await;
        match &d.chosen {
            Some(c) => {
                let st = streams(e, &c.vid).await;
                println!(
                    "   replacement: {} | {} | {} s [{}] {}% — {}; streams: {:?} ({} ms)",
                    c.title,
                    c.artist,
                    c.dur / 1000,
                    c.vid,
                    c.confidence,
                    c.why,
                    st,
                    t2.elapsed().as_millis()
                );
            }
            None => println!("   replacement: none ({} ms)", t2.elapsed().as_millis()),
        }
        for j in d.considered.iter().filter(|j| !j.accepted).take(4) {
            println!("     rejected: {} | {} — {}", j.title, j.artist, j.why);
        }
    }

    // a song that doesn't exist: nothing may be accepted
    let want = want_of("Zqxv Plorbing Wendlemoot", "Nobody Known Here", 200_000);
    let d = e.discover(&want, "AAAAAAAAAAA").await;
    println!(
        "## nonexistent song: chosen {:?}, {} results considered",
        d.chosen.map(|c| c.title),
        d.considered.len()
    );

    let t = Instant::now();
    let r = e.search_tracks("qzxwvkj plmnbtr 48151623 zzkvq").await;
    println!(
        "## gibberish search: {:?} ({} ms)",
        r.map(|v| v.len()),
        t.elapsed().as_millis()
    );
}
