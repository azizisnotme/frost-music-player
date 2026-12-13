use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq)]
enum State {
    Closed,
    Open,
    HalfOpen,
}

struct Entry {
    state: State,
    fails: u32,
    opened_at: Instant,
}

impl Default for Entry {
    fn default() -> Self {
        Entry {
            state: State::Closed,
            fails: 0,
            opened_at: Instant::now(),
        }
    }
}

pub struct Breakers {
    threshold: u32,
    cooldown: Duration,
    entries: Mutex<HashMap<String, Entry>>,
}

impl Breakers {
    pub fn new(threshold: u32, cooldown: Duration) -> Self {
        Breakers {
            threshold,
            cooldown,
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub fn ready(&self, key: &str) -> bool {
        let mut map = self.entries.lock().unwrap();
        let e = map.entry(key.to_string()).or_default();
        match e.state {
            State::Closed | State::HalfOpen => true,
            State::Open => {
                if e.opened_at.elapsed() >= self.cooldown {
                    e.state = State::HalfOpen;
                    true
                } else {
                    false
                }
            }
        }
    }

    pub fn succeeded(&self, key: &str) {
        let mut map = self.entries.lock().unwrap();
        let e = map.entry(key.to_string()).or_default();
        e.state = State::Closed;
        e.fails = 0;
    }

    pub fn failed(&self, key: &str) {
        let mut map = self.entries.lock().unwrap();
        let e = map.entry(key.to_string()).or_default();
        e.fails += 1;
        if e.state == State::HalfOpen || e.fails >= self.threshold {
            e.state = State::Open;
            e.opened_at = Instant::now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_after_threshold_and_recovers() {
        let b = Breakers::new(3, Duration::from_millis(40));
        let k = "piped";
        assert!(b.ready(k));
        b.failed(k);
        b.failed(k);
        assert!(b.ready(k));
        b.failed(k);
        assert!(!b.ready(k));
        std::thread::sleep(Duration::from_millis(50));
        assert!(b.ready(k));
        b.succeeded(k);
        assert!(b.ready(k));
    }

    #[test]
    fn half_open_failure_reopens() {
        let b = Breakers::new(1, Duration::from_millis(20));
        let k = "api";
        b.failed(k);
        assert!(!b.ready(k));
        std::thread::sleep(Duration::from_millis(25));
        assert!(b.ready(k));
        b.failed(k);
        assert!(!b.ready(k));
    }
}
