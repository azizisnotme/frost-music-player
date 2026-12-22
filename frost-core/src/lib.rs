/// The HTTP client type the engine uses, for callers that share it.
pub use reqwest;
pub mod audio;
pub mod blob;
pub mod breaker;
pub mod cache;
pub mod catalog;
pub mod download;
pub mod import;
pub mod library;
pub mod log;
pub mod lyrics;
pub mod matching;
pub mod model;
pub mod offline;
#[cfg(feature = "native-youtube")]
pub mod phone_yt;
pub mod playlist;
pub mod search;
pub mod spotify;
pub mod stream;
pub mod update;

use anyhow::Result;
use audio::{Resolver, Stream};
use breaker::Breakers;
use cache::Cache;
use lyrics::LyricsEngine;
use model::{Lyrics, Track};
use search::{SearchConfig, SearchEngine};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use stream::AudioServer;

pub struct Engine {
    pub search: SearchEngine,
    pub lyrics: LyricsEngine,
    pub resolver: Arc<Resolver>,
    pub audio: Option<Arc<AudioServer>>,
    pub http: reqwest::Client,
    pub cache: Arc<Cache>,
}

pub struct EngineOptions {
    pub config: SearchConfig,
    /// fetch Frost's own yt-dlp when it is missing (the app does; tests and tools don't)
    pub provision: bool,
    pub data_dir: PathBuf,
}

impl Engine {
    pub fn new(cache_path: &Path, config: SearchConfig) -> Result<Self> {
        let dir = cache_path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(std::env::temp_dir);
        let cache = Arc::new(Cache::open(cache_path)?);
        Self::build(
            cache,
            EngineOptions {
                config,
                provision: false,
                data_dir: dir,
            },
        )
    }

    pub fn with_options(cache_path: &Path, opts: EngineOptions) -> Result<Self> {
        let cache = Arc::new(Cache::open(cache_path)?);
        Self::build(cache, opts)
    }

    pub fn in_memory(config: SearchConfig) -> Result<Self> {
        let cache = Arc::new(Cache::memory()?);
        Self::build(
            cache,
            EngineOptions {
                config,
                provision: false,
                data_dir: std::env::temp_dir(),
            },
        )
    }

    fn build(cache: Arc<Cache>, opts: EngineOptions) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent("Frost/2.4 (+https://frost.app)")
            .connect_timeout(Duration::from_secs(6))
            .build()?;
        let breakers = Arc::new(Breakers::new(3, Duration::from_secs(60)));
        log::to_file(&opts.data_dir);
        let bin = audio::locate(&opts.data_dir);
        log::line("boot", &format!("yt-dlp={bin:?}"));
        let fresh = bin.as_deref() == Some(audio::private_exe(&opts.data_dir).as_path());
        let resolver = Arc::new(Resolver::new(bin, cache.clone(), audio::default_breakers()));
        if opts.provision && !fresh {
            resolver.provision(opts.data_dir.clone());
        }
        let mut search = SearchEngine::new(http.clone(), cache.clone(), breakers, opts.config);
        search.with_local(resolver.clone());
        let lyrics = LyricsEngine::new(http.clone(), cache.clone());
        let audio = if resolver.available() {
            match stream::start(resolver.clone(), opts.data_dir.clone()) {
                Ok(s) => {
                    log::line("boot", &format!("relay up on {}", s.base()));
                    Some(s)
                }
                Err(e) => {
                    log::line("boot", &format!("relay FAILED: {e}"));
                    None
                }
            }
        } else {
            log::line("boot", "no yt-dlp, relay not started");
            None
        };
        Ok(Engine {
            search,
            lyrics,
            resolver,
            audio,
            http,
            cache,
        })
    }

    pub async fn search_tracks(&self, query: &str) -> Result<Vec<Track>> {
        let got = self.search.search(query).await;
        match &got {
            Ok(rows) => log::line("search", &format!("{} rows", rows.len())),
            Err(e) => log::line("search", &format!("FAILED: {e}")),
        }
        got
    }

    pub async fn find_lyrics(
        &self,
        title: &str,
        artist: &str,
        vid: &str,
        dur_ms: u64,
    ) -> Result<Option<Lyrics>> {
        self.lyrics.find(title, artist, vid, dur_ms).await
    }

    pub fn audio_base(&self) -> String {
        let base = self.audio.as_ref().map(|a| a.base()).unwrap_or_default();
        log::line(
            "base",
            &format!(
                "asked; resolver={} server={} -> {:?}",
                self.resolver.available(),
                self.audio.is_some(),
                base
            ),
        );
        base
    }

    pub async fn resolve_audio(&self, vid: &str) -> Result<Stream> {
        let resolver = self.resolver.clone();
        let want = vid.to_string();
        tokio::task::spawn_blocking(move || resolver.resolve(&want)).await?
    }

    /// Resolves `vid`, retrying once a moment later when the failure looks temporary.
    pub async fn try_resolve(
        &self,
        vid: &str,
    ) -> std::result::Result<Stream, (audio::Failure, String)> {
        let mut last = (audio::Failure::Extraction, String::new());
        for attempt in 0..2 {
            match self.resolve_audio(vid).await {
                Ok(s) => return Ok(s),
                Err(e) => {
                    let msg = e.to_string();
                    last = (audio::classify(&msg), msg);
                    if attempt == 0 && last.0.transient() {
                        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
                        continue;
                    }
                    break;
                }
            }
        }
        Err(last)
    }

    /// Looks for another upload of `want`: up to three searches at once, every result judged by
    /// `matching`, then the best two accepted ones resolved at once (and the next two if both fail).
    pub async fn discover(&self, want: &import::ITrack, except: &str) -> Discovery {
        let qs = matching::queries(want);
        let one = |i: usize| {
            let q = qs.get(i).cloned();
            async move {
                match q {
                    Some(q) => self.search.search(&q).await.unwrap_or_default(),
                    None => vec![],
                }
            }
        };
        let (a, b, c) = tokio::join!(one(0), one(1), one(2));
        let rows: Vec<Track> = a.into_iter().chain(b).chain(c).collect();
        let considered = matching::rank(want, &rows, except);
        let mut d = Discovery {
            queries: qs.clone(),
            considered: considered.clone(),
            ..Default::default()
        };
        let ok: Vec<&matching::Judged> = considered.iter().filter(|j| j.accepted).take(4).collect();
        for pair in ok.chunks(2) {
            let first = self.resolve_audio(&pair[0].vid);
            let second = async {
                match pair.get(1) {
                    Some(j) => Some(self.resolve_audio(&j.vid).await),
                    None => None,
                }
            };
            let (x, y) = tokio::join!(first, second);
            for (j, r) in pair.iter().zip([Some(x), y]) {
                match r {
                    Some(Ok(_)) if d.chosen.is_none() => d.chosen = Some((*j).clone()),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => d.tried.push((j.vid.clone(), e.to_string())),
                    None => {}
                }
            }
            if d.chosen.is_some() {
                break;
            }
        }
        if let Some(c) = &d.chosen {
            log::line(
                "substitute",
                &format!("{except} -> {} ({}%)", c.vid, c.confidence),
            );
        }
        d
    }
}

/// What a replacement search did, for the stored diagnostics.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct Discovery {
    pub queries: Vec<String>,
    pub considered: Vec<matching::Judged>,
    pub chosen: Option<matching::Judged>,
    /// accepted candidates that didn't play, with the error
    pub tried: Vec<(String, String)>,
}

impl Discovery {
    /// Plain-text diagnostics: the queries, every result with its verdict, and the outcome.
    pub fn report(&self, want: &import::ITrack, why: &str) -> String {
        let mut s = format!(
            "Requested: {} — {} ({} s)\nOriginal upload failed: {why}\nSearches: {}\n",
            want.title,
            want.artist,
            want.dur / 1000,
            self.queries.join(" | ")
        );
        for j in self.considered.iter().take(25) {
            s.push_str(&format!(
                "  {} {:>3}%  {} — {} ({} s): {}\n",
                if j.accepted { "+" } else { "-" },
                j.confidence,
                j.title,
                j.artist,
                j.dur / 1000,
                j.why
            ));
        }
        for (vid, e) in &self.tried {
            s.push_str(&format!("  tried {vid}, didn't play: {e}\n"));
        }
        match &self.chosen {
            Some(c) => s.push_str(&format!(
                "Chosen: {} — {} [{}] at {}%: {}\n",
                c.title, c.artist, c.vid, c.confidence, c.why
            )),
            None => s.push_str(
                "Chosen: nothing; no upload was close enough to be the same recording.\n",
            ),
        }
        s
    }
}
