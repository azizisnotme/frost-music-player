//! Offline copies of streamed songs. YouTube audio is never kept: a streamed song plays offline only
//! when the same recording exists on the Internet Archive under a license that permits copying
//! (Creative Commons or public domain). The copy must be the same recording: same title, artist,
//! version and length. Anything less certain is reported as "no authorized offline version".

use crate::download::{self, DlTrack};
use crate::import::{clean_title, ITrack};
use crate::matching::{self, Judged};
use crate::model::Track;

/// Licenses that allow keeping a copy. archive.org items may also carry rights statements such as
/// "In Copyright", which do not.
pub fn open_license(url: &str) -> bool {
    let u = url.trim().to_ascii_lowercase();
    let u = u
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.");
    u.starts_with("creativecommons.org/licenses/")
        || u.starts_with("creativecommons.org/publicdomain/")
}

/// Words in an album or item title that make it a different recording (a concert, a session).
const OTHER_RECORDING: [&str; 9] = [
    "live",
    "concert",
    "session",
    "sessions",
    "bootleg",
    "demo",
    "rehearsal",
    "soundboard",
    "unplugged",
];

fn looks_like_concert(album: &str) -> bool {
    let low = album.to_lowercase();
    // etree-style dates: 1977-05-08, 1977.05.08
    let dated = low.as_bytes().windows(10).any(|w| {
        w[0..4].iter().all(u8::is_ascii_digit)
            && matches!(w[4], b'-' | b'.')
            && w[5..7].iter().all(u8::is_ascii_digit)
            && w[4] == w[7]
            && w[8..10].iter().all(u8::is_ascii_digit)
    });
    dated
        || crate::import::words(&low)
            .iter()
            .any(|w| OTHER_RECORDING.contains(&w.as_str()))
}

/// Same rules as a streaming replacement (`matching::judge`: every title word, the same artist, no
/// other version), plus what a permanent copy needs: a known length within 5 % (at least 6 s) of the
/// song's own, an open license, and not taken from a concert or session release.
pub fn judge_copy(want: &ITrack, t: &DlTrack) -> Judged {
    let row = Track {
        vid: t.url.clone(),
        title: t.title.clone(),
        artist: t.artist.clone(),
        dur: t.dur,
        thumb: String::new(),
    };
    let j = matching::judge(want, &row);
    let no = |mut j: Judged, why: String| {
        j.accepted = false;
        j.why = why;
        j
    };
    if !j.accepted {
        return j;
    }
    if !open_license(&t.license) {
        return no(
            j,
            format!("license doesn't permit keeping a copy ({})", t.license),
        );
    }
    if want.dur == 0 || t.dur == 0 {
        return no(
            j,
            "length unknown, so it can't be confirmed as the same recording".into(),
        );
    }
    let diff = want.dur.abs_diff(t.dur);
    if diff > (want.dur / 20).max(6_000) {
        return no(j, format!("length differs by {} s", diff / 1000));
    }
    let asked = want.title.to_lowercase();
    if looks_like_concert(&t.album) && !OTHER_RECORDING.iter().any(|w| asked.contains(w)) {
        return no(j, format!("from a live or session release ({})", t.album));
    }
    j
}

pub enum Found {
    /// the copy to download, its confidence and why it was accepted
    Copy(Box<(DlTrack, Judged)>),
    /// no authorized copy: why, in words
    None(String),
}

/// Searches the Internet Archive for an openly licensed copy of the same recording.
pub async fn find(http: &reqwest::Client, want: &ITrack) -> anyhow::Result<Found> {
    if want.dur == 0 {
        return Ok(Found::None(
            "the song's length is unknown, so no copy can be confirmed".into(),
        ));
    }
    let title = clean_title(&want.title).replace('"', "");
    let artist = want
        .artist
        .split([',', '&', ';'])
        .next()
        .unwrap_or("")
        .trim()
        .replace('"', "");
    if title.is_empty() || artist.is_empty() {
        return Ok(Found::None("title or artist missing".into()));
    }
    let queries = [
        format!("title:(\"{title}\") AND creator:(\"{artist}\") AND NOT collection:(etree)"),
        format!("\"{title}\" AND creator:(\"{artist}\") AND NOT collection:(etree)"),
    ];
    let mut items = vec![];
    for q in &queries {
        for it in download::search(http, q).await? {
            if open_license(&it.license) && !items.iter().any(|x: &download::DlItem| x.id == it.id)
            {
                items.push(it);
            }
        }
        if !items.is_empty() {
            break;
        }
    }
    if items.is_empty() {
        return Ok(Found::None(
            "no openly licensed copy on the Internet Archive".into(),
        ));
    }
    let mut best: Option<(DlTrack, Judged)> = None;
    let mut last_no = String::new();
    for it in items.iter().take(6) {
        let Ok(tracks) = download::item(http, &it.id).await else {
            continue;
        };
        for t in tracks {
            let j = judge_copy(want, &t);
            if !j.accepted {
                last_no = format!("closest: “{}” by {}: {}", t.title, t.artist, j.why);
                continue;
            }
            if best
                .as_ref()
                .is_none_or(|(_, b)| j.confidence > b.confidence)
            {
                best = Some((t, j));
            }
        }
    }
    Ok(match best {
        Some(b) => Found::Copy(Box::new(b)),
        None => Found::None(if last_no.is_empty() {
            "no matching recording in the licensed results".into()
        } else {
            last_no
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dl(title: &str, artist: &str, album: &str, dur: u64, license: &str) -> DlTrack {
        DlTrack {
            url: "https://archive.org/download/x/a.mp3".into(),
            title: title.into(),
            artist: artist.into(),
            album: album.into(),
            dur,
            license: license.into(),
            ..Default::default()
        }
    }
    const CC: &str = "https://creativecommons.org/licenses/by/4.0/";

    #[test]
    fn licenses_that_permit_copies() {
        assert!(open_license(CC));
        assert!(open_license(
            "http://creativecommons.org/publicdomain/zero/1.0/"
        ));
        assert!(!open_license("http://rightsstatements.org/vocab/InC/1.0/"));
        assert!(!open_license(
            "https://example.com/creativecommons.org/licenses/"
        ));
        assert!(!open_license(""));
    }

    #[test]
    fn only_the_same_recording_is_accepted() {
        let want = matching::want_of("Monkeys Spinning Monkeys", "Kevin MacLeod", 123_000);
        assert!(
            judge_copy(
                &want,
                &dl(
                    "Monkeys Spinning Monkeys",
                    "Kevin MacLeod",
                    "Single",
                    124_500,
                    CC
                )
            )
            .accepted
        );
        for (t, why) in [
            (
                dl(
                    "Monkeys Spinning Monkeys (Remix)",
                    "Kevin MacLeod",
                    "",
                    123_000,
                    CC,
                ),
                "remix",
            ),
            (
                dl(
                    "Monkeys Spinning Monkeys",
                    "Some Cover Band",
                    "",
                    123_000,
                    CC,
                ),
                "other artist",
            ),
            (
                dl("Monkeys Spinning Monkeys", "Kevin MacLeod", "", 150_000, CC),
                "length",
            ),
            (
                dl("Monkeys Spinning Monkeys", "Kevin MacLeod", "", 0, CC),
                "unknown length",
            ),
            (
                dl(
                    "Monkeys Spinning Monkeys",
                    "Kevin MacLeod",
                    "Live at the Fillmore",
                    123_000,
                    CC,
                ),
                "live album",
            ),
            (
                dl(
                    "Monkeys Spinning Monkeys",
                    "Kevin MacLeod",
                    "kml2011-05-08.sbd",
                    123_000,
                    CC,
                ),
                "concert date",
            ),
            (
                dl(
                    "Monkeys Spinning Monkeys",
                    "Kevin MacLeod",
                    "",
                    123_000,
                    "http://rightsstatements.org/vocab/InC/1.0/",
                ),
                "license",
            ),
            (
                dl(
                    "Monkeys Spinning Monkeys (Piano Version)",
                    "Kevin MacLeod",
                    "",
                    123_000,
                    CC,
                ),
                "other version",
            ),
        ] {
            let j = judge_copy(&want, &t);
            assert!(!j.accepted, "{why} was accepted: {}", j.why);
        }
        // a song whose length isn't known can't be confirmed
        let blind = matching::want_of("Monkeys Spinning Monkeys", "Kevin MacLeod", 0);
        assert!(
            !judge_copy(
                &blind,
                &dl("Monkeys Spinning Monkeys", "Kevin MacLeod", "", 123_000, CC)
            )
            .accepted
        );
    }
}
