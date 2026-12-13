use anyhow::Result;
use rusqlite::Connection;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct Cache {
    conn: Mutex<Connection>,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

impl Cache {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS kv (
                k TEXT PRIMARY KEY,
                v TEXT NOT NULL,
                t INTEGER NOT NULL,
                miss INTEGER NOT NULL DEFAULT 0
            );",
        )?;
        Ok(Cache {
            conn: Mutex::new(conn),
        })
    }

    pub fn get(&self, key: &str, ttl_secs: i64) -> Option<String> {
        let conn = self.conn.lock().ok()?;
        let row: Option<(String, i64, i64)> = conn
            .query_row("SELECT v, t, miss FROM kv WHERE k = ?1", [key], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .ok();
        let (v, t, miss) = row?;
        if ttl_secs > 0 && now() - t > ttl_secs {
            return None;
        }
        if miss != 0 {
            return None;
        }
        Some(v)
    }

    pub fn is_miss(&self, key: &str, ttl_secs: i64) -> bool {
        let conn = match self.conn.lock() {
            Ok(c) => c,
            Err(_) => return false,
        };
        let row: Option<(i64, i64)> = conn
            .query_row("SELECT t, miss FROM kv WHERE k = ?1", [key], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .ok();
        match row {
            Some((t, miss)) => miss != 0 && (ttl_secs <= 0 || now() - t <= ttl_secs),
            None => false,
        }
    }

    pub fn put(&self, key: &str, value: &str) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute(
                "INSERT INTO kv (k, v, t, miss) VALUES (?1, ?2, ?3, 0)
                 ON CONFLICT(k) DO UPDATE SET v = ?2, t = ?3, miss = 0",
                rusqlite::params![key, value, now()],
            );
        }
    }

    pub fn put_miss(&self, key: &str) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute(
                "INSERT INTO kv (k, v, t, miss) VALUES (?1, '', ?2, 1)
                 ON CONFLICT(k) DO UPDATE SET v = '', t = ?2, miss = 1",
                rusqlite::params![key, now()],
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_ttl() {
        let c = Cache::memory().unwrap();
        assert_eq!(c.get("a", 60), None);
        c.put("a", "hello");
        assert_eq!(c.get("a", 60).as_deref(), Some("hello"));
        assert_eq!(c.get("a", 0).as_deref(), Some("hello"));
    }

    #[test]
    fn miss_is_remembered_then_distinct_from_hit() {
        let c = Cache::memory().unwrap();
        c.put_miss("gone");
        assert!(c.is_miss("gone", 60));
        assert_eq!(c.get("gone", 60), None);
        c.put("gone", "found");
        assert!(!c.is_miss("gone", 60));
        assert_eq!(c.get("gone", 60).as_deref(), Some("found"));
    }
}
