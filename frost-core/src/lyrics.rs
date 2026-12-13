use crate::cache::Cache;
use crate::model::{LyricLine, Lyrics};
use anyhow::{anyhow, Result};
use regex::Regex;
use serde_json::Value;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

const LR: &str = "https://lrclib.net/api";
const OVH: &str = "https://api.lyrics.ovh/v1";
const DAY: i64 = 86_400;

static NOISE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(official|lyrics?|lyric video|music video|video|audio|visuali[sz]er|hd|hq|4k|mv|remaster(?:ed)?(?: \d{4})?|explicit|clean|full song|full version|topic)\b").unwrap()
});
static BRACKETS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*[\(\[]([^\)\]]*)[\)\]]").unwrap());
static KEEP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(feat|ft|with|version)\b").unwrap());
static TAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\s*[-–—]\s*(official|lyrics?|audio|video|topic).*$").unwrap()
});
static PIPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\|.*$").unwrap());
static WS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());
static ARTIST_TAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\s*(vevo|official|music|records|entertainment|tv|channel)$").unwrap()
});
static TOPIC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\s*[-–]\s*topic$").unwrap());
static SPLIT_ARTIST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\s*(?:,|&|\band\b|\bx\b|\bfeat\.?\b|\bft\.?\b|\bwith\b)\s*").unwrap()
});
static NONWORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^a-z0-9]+").unwrap());
static DASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.+?)\s+[-–—]\s+(.+)$").unwrap());
static INSTRUMENTAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(instrumental|piano (?:version|cover|arrangement)|karaoke|backing track|no vocals|vocal[- ]?less|music box (?:version|cover)|orchestral version|type beat)\b").unwrap()
});

fn fold(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => 'a',
            'è' | 'é' | 'ê' | 'ë' => 'e',
            'ì' | 'í' | 'î' | 'ï' => 'i',
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' => 'o',
            'ù' | 'ú' | 'û' | 'ü' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            'ý' | 'ÿ' => 'y',
            other => other,
        })
        .collect()
}

pub fn clean_title(s: &str) -> String {
    let t = BRACKETS.replace_all(s, |caps: &regex::Captures| {
        let inner = &caps[1];
        if NOISE.is_match(inner) && !KEEP.is_match(inner) {
            String::new()
        } else {
            caps[0].to_string()
        }
    });
    let t = PIPE.replace_all(&t, "");
    let t = TAIL.replace_all(&t, "");
    let t = WS.replace_all(&t, " ");
    let out = t.trim().to_string();
    if out.is_empty() {
        s.trim().to_string()
    } else {
        out
    }
}

pub fn clean_artist(s: &str) -> String {
    let t = TOPIC.replace_all(s, "");
    let t = ARTIST_TAIL.replace_all(&t, "");
    WS.replace_all(&t, " ").trim().to_string()
}

fn primary(a: &str) -> String {
    SPLIT_ARTIST
        .split(a)
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

fn norm(s: &str) -> String {
    let f = fold(&s.to_lowercase());
    let no_brackets = BRACKETS.replace_all(&f, " ");
    let amp = no_brackets.replace('&', " and ");
    let w = NONWORD.replace_all(&amp, " ");
    WS.replace_all(&w, " ").trim().to_string()
}

fn toks(s: &str) -> Vec<String> {
    norm(s)
        .split(' ')
        .filter(|x| !x.is_empty())
        .map(|x| x.to_string())
        .collect()
}

fn overlap(a: &str, b: &str) -> f64 {
    let ta: std::collections::HashSet<String> = toks(a).into_iter().collect();
    let tb: std::collections::HashSet<String> = toks(b).into_iter().collect();
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let n = ta.iter().filter(|x| tb.contains(*x)).count();
    n as f64 / ta.len().min(tb.len()) as f64
}

pub fn title_score(want: &str, got: &str) -> f64 {
    let w = norm(want);
    let g = norm(got);
    if w.is_empty() || g.is_empty() {
        return 0.0;
    }
    if w == g {
        return 1.0;
    }
    if w.contains(&g) || g.contains(&w) {
        return 0.72;
    }
    let o = overlap(&w, &g);
    let wl = toks(&w).len();
    let gl = toks(&g).len();
    let j = o * (wl.min(gl) as f64) / (wl.max(gl).max(1) as f64);
    if j >= 0.7 {
        0.5
    } else {
        0.0
    }
}

pub fn readings(title: &str, artist: &str) -> Vec<(String, String)> {
    let raw = title.to_string();
    let ch = clean_artist(artist);
    let mut out: Vec<(String, String)> = Vec::new();
    let mut add = |ti: String, ar: String| {
        let ti = ti.trim().to_string();
        let ar = ar.trim().to_string();
        if !ti.is_empty() && !out.iter().any(|o| o.0 == ti && o.1 == ar) {
            out.push((ti, ar));
        }
    };
    let ct = clean_title(&raw);
    if let Some(m) = DASH.captures(&ct) {
        add(clean_title(&m[2]), primary(&m[1]));
        add(clean_title(&m[1]), primary(&m[2]));
    }
    add(ct.clone(), primary(&ch));
    add(ct.clone(), ch.clone());
    if ct != raw {
        add(raw, primary(&ch));
    }
    out
}

pub fn looks_instrumental(s: &str) -> bool {
    INSTRUMENTAL.is_match(s)
}

pub fn parse_lrc(s: &str) -> Vec<LyricLine> {
    let tag = Regex::new(r"\[(\d+):(\d+(?:\.\d+)?)\]").unwrap();
    let strip_tags = Regex::new(r"\[[^\]]*\]").unwrap();
    let mut out: Vec<LyricLine> = Vec::new();
    for line in s.split('\n') {
        let stamps: Vec<_> = tag.captures_iter(line).collect();
        if stamps.is_empty() {
            continue;
        }
        let tx = strip_tags.replace_all(line, "").trim().to_string();
        for c in stamps {
            let mm: f64 = c[1].parse().unwrap_or(0.0);
            let ss: f64 = c[2].parse().unwrap_or(0.0);
            out.push(LyricLine {
                t: mm * 60.0 + ss,
                tx: tx.clone(),
            });
        }
    }
    out.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
    out
}

fn plain_lines(s: &str) -> Vec<LyricLine> {
    s.replace('\r', "")
        .split('\n')
        .map(|l| LyricLine {
            t: 0.0,
            tx: l.trim().to_string(),
        })
        .collect()
}

fn strip_times(s: &str) -> String {
    let re = Regex::new(r"\[[^\]]*\]").unwrap();
    s.split('\n')
        .map(|l| re.replace_all(l, "").trim().to_string())
        .collect::<Vec<_>>()
        .join("\n")
}

struct Cand {
    track_name: String,
    artist_name: String,
    duration: i64,
    synced: Option<String>,
    plain: Option<String>,
    instrumental: bool,
}

fn cands_from(v: &Value, out: &mut Vec<Cand>) {
    let arr = if v.is_array() {
        v.as_array().cloned().unwrap_or_default()
    } else if v.is_object() {
        vec![v.clone()]
    } else {
        vec![]
    };
    for x in arr {
        let synced = x
            .get("syncedLyrics")
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let plain = x
            .get("plainLyrics")
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let instrumental = x
            .get("instrumental")
            .and_then(|s| s.as_bool())
            .unwrap_or(false);
        if synced.is_none() && plain.is_none() && !instrumental {
            continue;
        }
        out.push(Cand {
            track_name: x
                .get("trackName")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string(),
            artist_name: x
                .get("artistName")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string(),
            duration: x.get("duration").and_then(|s| s.as_i64()).unwrap_or(0),
            synced,
            plain,
            instrumental,
        });
    }
}

pub struct LyricsEngine {
    http: reqwest::Client,
    cache: Arc<Cache>,
}

impl LyricsEngine {
    pub fn new(http: reqwest::Client, cache: Arc<Cache>) -> Self {
        LyricsEngine { http, cache }
    }

    pub async fn find(
        &self,
        title: &str,
        artist: &str,
        vid: &str,
        dur_ms: u64,
    ) -> Result<Option<Lyrics>> {
        let key = if vid.is_empty() {
            format!("lyr:{}|{}", title, artist)
        } else {
            format!("lyr:{}", vid)
        };
        if let Some(hit) = self.cache.get(&key, 0) {
            if let Ok(l) = serde_json::from_str::<Lyrics>(&hit) {
                return Ok(Some(l));
            }
        }
        if self.cache.is_miss(&key, DAY) {
            return Ok(None);
        }

        if looks_instrumental(title) {
            let l = Lyrics {
                lines: vec![],
                synced: false,
                instrumental: true,
                src: "title".into(),
            };
            self.store(&key, &l);
            return Ok(Some(l));
        }

        let dur = (dur_ms / 1000) as i64;
        let r = readings(title, artist);
        let mut cands: Vec<Cand> = Vec::new();
        let mut limited = false;

        for (ti, ar) in r.iter().filter(|x| !x.1.is_empty()).take(2) {
            let mut url = format!("{}/get?track_name={}&artist_name={}", LR, enc(ti), enc(ar));
            if dur > 0 {
                url.push_str(&format!("&duration={}", dur));
            }
            match self.get_json(&url).await {
                Ok(Some(v)) => cands_from(&v, &mut cands),
                Ok(None) => {}
                Err(e) => {
                    if is_rate(&e) {
                        limited = true;
                    }
                }
            }
        }

        if cands.is_empty() {
            let want0 = r.first().map(|x| x.0.clone()).unwrap_or_default();
            let ar0 = r
                .iter()
                .find(|x| !x.1.is_empty())
                .map(|x| x.1.clone())
                .unwrap_or_default();
            let q = if ar0.is_empty() {
                want0.clone()
            } else {
                format!("{} {}", want0, ar0)
            };
            let url = format!("{}/search?q={}", LR, enc(&q));
            match self.get_json(&url).await {
                Ok(Some(v)) => cands_from(&v, &mut cands),
                Ok(None) => {}
                Err(e) => {
                    if is_rate(&e) {
                        limited = true;
                    }
                }
            }
        }

        let wants: Vec<String> = {
            let mut seen = Vec::new();
            for (t, _) in &r {
                if !seen.contains(t) {
                    seen.push(t.clone());
                }
            }
            seen
        };

        if let Some(best) = rank(&cands, &wants, title, dur) {
            let c = &cands[best];
            let out = if c.instrumental && c.synced.is_none() && c.plain.is_none() {
                Lyrics {
                    lines: vec![],
                    synced: false,
                    instrumental: true,
                    src: "LRCLIB".into(),
                }
            } else if let Some(sy) = &c.synced {
                let lines = parse_lrc(sy);
                if lines.len() > 2 {
                    Lyrics {
                        lines,
                        synced: true,
                        instrumental: false,
                        src: "LRCLIB".into(),
                    }
                } else {
                    let plain = c.plain.clone().unwrap_or_else(|| strip_times(sy));
                    Lyrics {
                        lines: plain_lines(&plain),
                        synced: false,
                        instrumental: false,
                        src: "LRCLIB".into(),
                    }
                }
            } else {
                let plain = c.plain.clone().unwrap_or_default();
                Lyrics {
                    lines: plain_lines(&plain),
                    synced: false,
                    instrumental: false,
                    src: "LRCLIB".into(),
                }
            };
            self.store(&key, &out);
            return Ok(Some(out));
        }

        for (ti, ar) in r.iter().filter(|x| !x.1.is_empty()).take(2) {
            let url = format!("{}/{}/{}", OVH, enc(&primary(ar)), enc(ti));
            if let Ok(Some(v)) = self.get_json(&url).await {
                if let Some(lyr) = v.get("lyrics").and_then(|s| s.as_str()) {
                    if lyr.trim().len() > 40 {
                        let out = Lyrics {
                            lines: plain_lines(lyr),
                            synced: false,
                            instrumental: false,
                            src: "lyrics.ovh".into(),
                        };
                        self.store(&key, &out);
                        return Ok(Some(out));
                    }
                }
            }
        }

        if limited {
            return Err(anyhow!("rate limited"));
        }
        self.cache.put_miss(&key);
        Ok(None)
    }

    fn store(&self, key: &str, l: &Lyrics) {
        if let Ok(js) = serde_json::to_string(l) {
            self.cache.put(key, &js);
        }
    }

    async fn get_json(&self, url: &str) -> Result<Option<Value>> {
        let resp = self
            .http
            .get(url)
            .timeout(Duration::from_millis(12000))
            .send()
            .await?;
        let code = resp.status().as_u16();
        if code == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(anyhow!("http {}", code));
        }
        Ok(Some(resp.json::<Value>().await?))
    }
}

fn enc(s: &str) -> String {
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

fn is_rate(e: &anyhow::Error) -> bool {
    e.to_string().contains("429")
}

fn rank(cands: &[Cand], wants: &[String], title: &str, dur: i64) -> Option<usize> {
    let mut best: Option<(usize, f64)> = None;
    for (i, c) in cands.iter().enumerate() {
        let ts = wants
            .iter()
            .map(|w| title_score(w, &c.track_name))
            .fold(0.0_f64, f64::max)
            .max(title_score(title, &c.track_name));
        let as_ = overlap(title, &c.artist_name).max(if overlap(&c.artist_name, title) >= 0.5 {
            0.8
        } else {
            0.0
        });
        let dd = if dur > 0 && c.duration > 0 {
            (c.duration - dur).abs()
        } else {
            99
        };
        let ds = if dd <= 3 {
            1.0
        } else if dd <= 8 {
            0.8
        } else if dd <= 15 {
            0.5
        } else if dd <= 30 {
            0.2
        } else {
            0.0
        };
        let pass = ts >= 0.5 && (as_ >= 0.5 || (ts >= 1.0 && dd <= 10));
        if !pass {
            continue;
        }
        let score = 3.0 * ts + 1.5 * as_ + 1.5 * ds + if c.synced.is_some() { 0.4 } else { 0.0 };
        if best.map(|(_, b)| score > b).unwrap_or(true) {
            best = Some((i, score));
        }
    }
    best.map(|(i, _)| i)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_cleaning_drops_noise_keeps_feat() {
        assert_eq!(
            clean_title("Blinding Lights (Official Video)"),
            "Blinding Lights"
        );
        assert_eq!(
            clean_title("Levitating (feat. DaBaby)"),
            "Levitating (feat. DaBaby)"
        );
        assert_eq!(clean_title("Song Name | Topic Channel"), "Song Name");
    }

    #[test]
    fn artist_cleaning() {
        assert_eq!(clean_artist("Taylor Swift - Topic"), "Taylor Swift");
        assert_eq!(clean_artist("ColdplayVEVO"), "Coldplay");
        assert_eq!(clean_artist("Sony Music"), "Sony");
    }

    #[test]
    fn readings_split_artist_song() {
        let r = readings(
            "The Weeknd - Blinding Lights (Official Video)",
            "TheWeekndVEVO",
        );
        assert!(r
            .iter()
            .any(|(t, a)| t == "Blinding Lights" && a == "The Weeknd"));
    }

    #[test]
    fn scoring_and_fold() {
        assert_eq!(title_score("Creep", "Creep"), 1.0);
        assert!(title_score("Creep", "Creep (Radio Edit)") >= 0.72);
        assert_eq!(norm("Beyoncé"), "beyonce");
    }

    #[test]
    fn lrc_parsing() {
        let lines = parse_lrc("[00:12.50]Hello\n[00:15.00]World\nno stamp");
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].t, 12.5);
        assert_eq!(lines[0].tx, "Hello");
        assert_eq!(lines[1].t, 15.0);
    }

    #[test]
    fn instrumental_detection() {
        assert!(looks_instrumental("Clair de Lune (Piano Version)"));
        assert!(!looks_instrumental("Clair de Lune"));
    }
}
