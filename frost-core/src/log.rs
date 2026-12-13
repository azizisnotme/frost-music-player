use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static SINK: OnceLock<Option<Mutex<PathBuf>>> = OnceLock::new();

pub fn to_file(dir: &Path) {
    let path = dir.join("frost-debug.log");
    let _ = std::fs::write(&path, b"");
    let _ = SINK.set(Some(Mutex::new(path)));
}

fn stamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let t = secs % 86400;
    format!("{:02}:{:02}:{:02}", t / 3600, (t % 3600) / 60, t % 60)
}

pub fn line(tag: &str, msg: &str) {
    let Some(Some(lock)) = SINK.get() else { return };
    let Ok(path) = lock.lock() else { return };
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&*path)
    {
        let _ = writeln!(f, "{} [{}] {}", stamp(), tag, redact(msg));
    }
}

/// The relay's access token (`/a/<hex>`) never reaches the log file.
pub fn redact(msg: &str) -> String {
    let mut out = String::with_capacity(msg.len());
    let mut rest = msg;
    while let Some(i) = rest.find("/a/") {
        out.push_str(&rest[..i + 3]);
        rest = &rest[i + 3..];
        let n = rest.bytes().take_while(u8::is_ascii_hexdigit).count();
        if n >= 16 {
            out.push_str("<token>");
            rest = &rest[n..];
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_relay_token_is_hidden() {
        assert_eq!(
            super::redact("relay up on http://127.0.0.1:5/a/c521f8ab6de787f409c38728666d7927/x"),
            "relay up on http://127.0.0.1:5/a/<token>/x"
        );
        assert_eq!(super::redact("/a/short and /a/"), "/a/short and /a/");
    }
}
