use frost_core::audio::{default_breakers, locate, Resolver};
use frost_core::cache::Cache;
use frost_core::stream;
use std::path::PathBuf;
use std::sync::Arc;

fn main() {
    let dir = std::env::temp_dir().join("frost-relay-example");
    std::fs::create_dir_all(&dir).ok();
    let bin = std::env::var("FROST_YTDLP")
        .ok()
        .map(PathBuf::from)
        .or_else(|| locate(&dir))
        .expect("no yt-dlp found: set FROST_YTDLP");
    let cache = Arc::new(Cache::open(&dir.join("cache.sqlite")).expect("cache"));
    let resolver = Arc::new(Resolver::new(Some(bin), cache, default_breakers()));
    let server = stream::start(resolver, dir.clone()).expect("relay");
    println!("{}", server.base());
    loop {
        std::thread::park();
    }
}
