//! Bounded timing spans for the desktop chat dispatch path.
//!
//! Spans name a stage (never prompt text, credentials or paths) and its
//! elapsed time. A span slower than `SLOW` is always written to stderr so a
//! regressed turn leaves evidence; `ASSISTANT_DISPATCH_TRACE=1` writes every
//! span for a measurement run. This records timing only and owns no retry,
//! lifecycle or delivery decision.
use std::{
    sync::OnceLock,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const SLOW: Duration = Duration::from_millis(500);

fn enabled_by(value: Option<&str>) -> bool {
    value == Some("1")
}

fn verbose() -> bool {
    static VERBOSE: OnceLock<bool> = OnceLock::new();
    *VERBOSE.get_or_init(|| enabled_by(std::env::var("ASSISTANT_DISPATCH_TRACE").ok().as_deref()))
}

fn wall_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

fn clean_detail(raw: &str) -> String {
    clean(raw, 128)
}

fn clean(raw: &str, limit: usize) -> String {
    raw.chars()
        .filter(|ch| ch.is_ascii_graphic() || *ch == ' ')
        .take(limit)
        .collect::<String>()
        .trim()
        .to_string()
}

pub(crate) struct Span {
    stage: &'static str,
    detail: String,
    started: Instant,
    started_wall_ms: u128,
}

pub(crate) fn span(stage: &'static str, detail: impl AsRef<str>) -> Span {
    Span {
        stage,
        detail: clean_detail(detail.as_ref()),
        started: Instant::now(),
        started_wall_ms: wall_ms(),
    }
}

impl Span {
    /// Record an intermediate point without ending the span.
    pub(crate) fn mark(&self, point: &'static str) {
        if verbose() {
            eprintln!("[assistant-dispatch] {} {} mark={point} at={:.1}ms", self.stage, self.detail,
                self.started.elapsed().as_secs_f64() * 1000.0);
        }
    }
}

impl Drop for Span {
    fn drop(&mut self) {
        let elapsed = self.started.elapsed();
        if verbose() || elapsed >= SLOW {
            eprintln!("[assistant-dispatch] {} {} start={} elapsed={:.1}ms", self.stage, self.detail,
                self.started_wall_ms, elapsed.as_secs_f64() * 1000.0);
        }
    }
}

/// One cross-process point (e.g. a peer stream delta published or received by
/// the WebView). Returns whether tracing is on so the caller can stop sending
/// events; nothing is written when it is off.
pub(crate) fn event(stage: &str, detail: &str) -> bool {
    if !verbose() {
        return false;
    }
    eprintln!("{}", event_line(stage, detail));
    true
}

fn event_line(stage: &str, detail: &str) -> String {
    format!("[assistant-dispatch] {} {}", clean(stage, 48), clean(detail, 400))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracing_is_off_unless_the_variable_is_one() {
        assert!(!enabled_by(None));
        assert!(!enabled_by(Some("")));
        assert!(!enabled_by(Some("0")));
        assert!(!enabled_by(Some("true")));
        assert!(enabled_by(Some("1")));
    }

    #[test]
    fn an_event_is_one_bounded_ascii_line() {
        let line = event_line("stream.publish", "conv=c1 seq=2 chars=5 at=10\nsecret\u{1b}[31m");
        assert_eq!(line.lines().count(), 1);
        assert!(line.starts_with("[assistant-dispatch] stream.publish conv=c1 seq=2 chars=5 at=10"));
        assert!(line.is_ascii() && !line.contains('\u{1b}'));
        assert!(event_line("s", &"x".repeat(10_000)).len() < 500);
    }

    #[test]
    fn an_event_writes_nothing_and_reports_off_by_default() {
        assert!(!event("stream.publish", "conv=c1 seq=0 chars=1 at=1"));
    }
}
