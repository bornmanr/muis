//! Local-only Snor diagnostics.
//!
//! Everything here stays in `<state>/logs/snor.log` on this machine: no
//! network, no telemetry, no uploads. The log is metadata by default — model
//! file name, engine arguments, timings, HTTP status, error bodies and plan
//! steps. Prompt and answer text is never written, so a log cannot leak a
//! conversation.
//!
//! The file is `0600`, capped at [`MAX_BYTES`] and rotated once to
//! `snor.log.1`. Logging failures are ignored: diagnostics must never break
//! the assistant.

use std::collections::VecDeque;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Rotate once this many bytes are on disk.
pub const MAX_BYTES: u64 = 512 * 1024;
/// Longest value kept for one field.
const MAX_VALUE_CHARS: usize = 400;
/// Lines of engine stderr kept in memory for a failure.
pub const STDERR_TAIL: usize = 40;

/// Serializes writers so two threads cannot interleave half a line.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Append one JSON line. Never panics and never returns an error.
pub fn event(path: &Path, event: &str, fields: &[(&str, String)]) {
    let line = match line(event, fields) {
        Some(line) => line,
        None => return,
    };
    let _guard = match WRITE_LOCK.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let _ = rotate(path);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Ok(mut file) = options.open(path) {
        let _ = file.write_all(line.as_bytes());
        let _ = file.write_all(b"\n");
    }
}

/// Build the JSON line, or `None` when serialization fails.
fn line(event: &str, fields: &[(&str, String)]) -> Option<String> {
    let mut map = serde_json::Map::new();
    map.insert(
        "at".into(),
        serde_json::Value::from(now_millis()),
    );
    map.insert("event".into(), serde_json::Value::from(clean(event)));
    for (key, value) in fields {
        map.insert((*key).into(), serde_json::Value::from(clean(value)));
    }
    serde_json::to_string(&map).ok()
}

/// Single line, no control characters, bounded length.
fn clean(value: &str) -> String {
    let text: String = value
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .take(MAX_VALUE_CHARS)
        .collect();
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if value.chars().count() > MAX_VALUE_CHARS {
        format!("{text}…")
    } else {
        text
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

/// Move the log aside when it outgrows the cap; one generation is kept.
fn rotate(path: &Path) -> std::io::Result<()> {
    let size = match std::fs::metadata(path) {
        Ok(meta) => meta.len(),
        Err(_) => return Ok(()),
    };
    if size < MAX_BYTES {
        return Ok(());
    }
    let older = match path.file_name().and_then(|name| name.to_str()) {
        Some(name) => path.with_file_name(format!("{name}.1")),
        None => return Ok(()),
    };
    let _ = std::fs::remove_file(&older);
    std::fs::rename(path, older)
}

/// Keep the last [`STDERR_TAIL`] engine lines from a reader thread.
pub fn push_tail(tail: &Mutex<VecDeque<String>>, line: String) {
    let mut lines = match tail.lock() {
        Ok(lines) => lines,
        Err(poisoned) => poisoned.into_inner(),
    };
    if lines.len() >= STDERR_TAIL {
        lines.pop_front();
    }
    lines.push_back(clean(&line));
}

/// Join the tail for an error message or a log field.
pub fn tail_text(tail: &Mutex<VecDeque<String>>) -> String {
    let lines = match tail.lock() {
        Ok(lines) => lines,
        Err(poisoned) => poisoned.into_inner(),
    };
    lines.iter().cloned().collect::<Vec<_>>().join(" | ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "muis-snor-log-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("snor.log")
    }

    #[test]
    fn writes_one_json_object_per_line() {
        let path = temp("line");
        event(&path, "engine_ready", &[("ms", "42".into())]);
        event(&path, "request_ok", &[("tokens", "7".into())]);
        let text = std::fs::read_to_string(&path).unwrap();
        let rows: Vec<serde_json::Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["event"], "engine_ready");
        assert_eq!(rows[0]["ms"], "42");
        assert!(rows[0]["at"].as_u64().is_some());
        assert_eq!(rows[1]["event"], "request_ok");
    }

    #[test]
    fn keeps_values_on_one_bounded_line() {
        let path = temp("clean");
        let noisy = format!("first\nsecond\u{1b}[0m {}", "x".repeat(MAX_VALUE_CHARS * 2));
        event(&path, "engine_exit", &[("stderr", noisy)]);
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.lines().count(), 1);
        let row: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
        let value = row["stderr"].as_str().unwrap();
        assert!(!value.contains('\n'));
        assert!(!value.contains('\u{1b}'));
        assert!(value.chars().count() <= MAX_VALUE_CHARS + 1);
    }

    #[test]
    fn rotates_into_one_older_file() {
        let path = temp("rotate");
        std::fs::write(&path, vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        event(&path, "engine_start", &[]);
        let older = path.with_file_name("snor.log.1");
        assert!(older.is_file());
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.lines().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let path = temp("mode");
        event(&path, "engine_start", &[]);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn the_engine_tail_is_bounded_and_joined() {
        let tail = Mutex::new(VecDeque::new());
        for i in 0..STDERR_TAIL + 5 {
            push_tail(&tail, format!("line {i}\n"));
        }
        let text = tail_text(&tail);
        assert!(!text.contains("line 0"));
        assert!(text.contains(&format!("line {}", STDERR_TAIL + 4)));
        assert!(!text.contains('\n'));
    }
}
