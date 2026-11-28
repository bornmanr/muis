//! Codex session discovery for exact resume.
//!
//! Codex writes one JSONL rollout per session under
//! `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<uuid>.jsonl`. The first line
//! is a `session_meta` record carrying the thread id and the directory the
//! session ran in. A tab that latched an id from the `notify` payload resumes
//! that exact id; a tab that never finished a turn falls back to the newest
//! rollout for its directory.
//!
//! Read-only and bounded: only the first line of the newest files is read,
//! so a years-old session store cannot stall a restore.

use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// One resumable codex session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub id: String,
    pub directory: String,
}

/// `$CODEX_HOME`, or `~/.codex` (`%USERPROFILE%\.codex` on Windows).
pub fn home() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("CODEX_HOME") {
        let path = PathBuf::from(home);
        if !path.as_os_str().is_empty() {
            return Some(path);
        }
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|home| PathBuf::from(home).join(".codex"))
}

/// Newest-first sessions, up to `limit`.
pub fn list_sessions(limit: usize) -> Vec<Session> {
    let Some(root) = home().map(|home| home.join("sessions")) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    collect(&root, &mut files, 0);
    // Newest file first: that is the order the restore resolver wants.
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.truncate(limit.max(1));
    files
        .into_iter()
        .filter_map(|(_, path)| read_session(&path))
        .collect()
}

/// True for the ids muis is willing to write into a shell.
pub fn valid_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, byte) in bytes.iter().enumerate() {
        let dash = matches!(i, 8 | 13 | 18 | 23);
        if dash {
            if *byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn collect(dir: &Path, out: &mut Vec<(SystemTime, PathBuf)>, depth: usize) {
    if depth > 4 || out.len() > 4_000 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == "archived" {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            collect(&path, out, depth + 1);
        } else if name.starts_with("rollout-") && name.ends_with(".jsonl") {
            let modified = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            out.push((modified, path));
        }
    }
}

fn read_session(path: &Path) -> Option<Session> {
    let file = File::open(path).ok()?;
    let mut line = String::new();
    BufReader::new(file).read_line(&mut line).ok()?;
    if let Some(session) = parse_session_meta(&line) {
        return Some(session);
    }
    // A truncated or older rollout may not have a usable first line; the
    // filename still carries the id, but without a cwd it can only be used
    // by a latched id.
    id_from_filename(path).map(|id| Session {
        id,
        directory: String::new(),
    })
}

/// Parse the `session_meta` first line.
pub fn parse_session_meta(line: &str) -> Option<Session> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("session_meta") {
        return None;
    }
    let payload = value.get("payload").unwrap_or(&value);
    let id = payload.get("id").and_then(|v| v.as_str())?.to_string();
    if !valid_session_id(&id) {
        return None;
    }
    let directory = payload
        .get("cwd")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Some(Session { id, directory })
}

/// `rollout-2026-01-01T00-00-00-<uuid>.jsonl` -> `<uuid>`.
pub fn id_from_filename(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let stem = name.strip_suffix(".jsonl")?;
    let id = &stem[stem.len().checked_sub(36)?..];
    valid_session_id(id).then(|| id.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_uuid_session_ids_only() {
        assert!(valid_session_id("01a120a6-e4a2-7440-ac83-f3bbbc58f4fa"));
        assert!(!valid_session_id("ses_abc"));
        assert!(!valid_session_id("01a120a6-e4a2-7440-ac83-f3bbbc58f4f"));
        assert!(!valid_session_id("01a120a6_e4a2_7440_ac83_f3bbbc58f4fa"));
        assert!(!valid_session_id("01a120a6-e4a2-7440-ac83-f3bbbc58f4fa\n"));
    }

    #[test]
    fn parses_session_meta_and_ignores_other_lines() {
        let meta = r#"{"timestamp":"2026-01-01T00:00:00Z","type":"session_meta","payload":{"id":"01a120a6-e4a2-7440-ac83-f3bbbc58f4fa","cwd":"/home/me/project"}}"#;
        assert_eq!(
            parse_session_meta(meta),
            Some(Session {
                id: "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa".into(),
                directory: "/home/me/project".into(),
            })
        );
        assert!(parse_session_meta(r#"{"type":"event_msg"}"#).is_none());
        assert!(parse_session_meta("not json").is_none());
    }

    #[test]
    fn reads_the_id_from_the_rollout_name() {
        let path =
            Path::new("/s/rollout-2026-01-01T00-00-00-01a120a6-e4a2-7440-ac83-f3bbbc58f4fa.jsonl");
        assert_eq!(
            id_from_filename(path).as_deref(),
            Some("01a120a6-e4a2-7440-ac83-f3bbbc58f4fa")
        );
        assert!(id_from_filename(Path::new("rollout-short.jsonl")).is_none());
    }
}
