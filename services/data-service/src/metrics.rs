//! Prometheus-format metrics, rendered by hand (no extra dependency).
//! Served on the loopback metrics port by `main.rs` (`/metrics`).
//! Scraped by the platform Prometheus; see
//! `infrastructure/observability/prometheus/prometheus.yml`.

use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Default)]
pub struct Metrics {
    pub mirrored_sessions: AtomicU64,
    pub mirrored_calls: AtomicU64,
    pub mirrored_rooms: AtomicU64,
    pub mirror_errors: AtomicU64,
    pub queries_total: AtomicU64,
    pub memory_stored_total: AtomicU64,
    pub memory_searches_total: AtomicU64,
    pub embed_errors: AtomicU64,
    pub presence_sets: AtomicU64,
    pub backfilled_total: AtomicU64,
}

impl Metrics {
    pub fn new() -> Self {
        Self::default()
    }

    fn inc(c: &AtomicU64) {
        c.fetch_add(1, Ordering::Relaxed);
    }

    fn get(c: &AtomicU64) -> u64 {
        c.load(Ordering::Relaxed)
    }

    pub fn render(&self) -> String {
        let mut out = String::new();
        let rows = [
            ("comms_data_mirrored_sessions_total", Self::get(&self.mirrored_sessions), "Sessions mirrored from NATS KV into Postgres"),
            ("comms_data_mirrored_calls_total", Self::get(&self.mirrored_calls), "Calls mirrored from NATS KV into Postgres"),
            ("comms_data_mirrored_rooms_total", Self::get(&self.mirrored_rooms), "Rooms mirrored from NATS KV into Postgres"),
            ("comms_data_mirror_errors_total", Self::get(&self.mirror_errors), "Mirror upsert failures"),
            ("comms_data_queries_total", Self::get(&self.queries_total), "mesh.data.query requests served"),
            ("comms_data_memory_stored_total", Self::get(&self.memory_stored_total), "Agent memories stored"),
            ("comms_data_memory_searches_total", Self::get(&self.memory_searches_total), "Agent memory searches served"),
            ("comms_data_embed_errors_total", Self::get(&self.embed_errors), "Local embedding failures"),
            ("comms_data_presence_sets_total", Self::get(&self.presence_sets), "Presence keys written to Redis"),
            ("comms_data_backfilled_total", Self::get(&self.backfilled_total), "KV records backfilled into Postgres at startup"),
        ];
        for (name, value, help) in rows {
            out.push_str(&format!("# HELP {name} {help}\n# TYPE {name} counter\n{name} {value}\n"));
        }
        out.push_str("# HELP comms_data_up Service is up (always 1 while serving)\n# TYPE comms_data_up gauge\ncomms_data_up 1\n");
        out
    }
}

pub fn bump(c: &AtomicU64) {
    Metrics::inc(c);
}

pub fn add(c: &AtomicU64, n: u64) {
    c.fetch_add(n, Ordering::Relaxed);
}
