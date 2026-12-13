use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Track {
    pub vid: String,
    pub title: String,
    pub artist: String,
    pub dur: u64,
    pub thumb: String,
}

impl Track {
    pub fn is_real(&self) -> bool {
        !self.vid.is_empty()
            && !self.title.is_empty()
            && (self.dur == 0 || self.dur <= 15 * 60 * 1000)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Lyrics {
    pub lines: Vec<LyricLine>,
    pub synced: bool,
    pub instrumental: bool,
    pub src: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LyricLine {
    pub t: f64,
    pub tx: String,
}
