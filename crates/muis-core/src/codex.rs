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

use serde::Serialize;

/// One resumable codex session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub id: String,
    pub directory: String,
    /// The thread name Codex recorded, when it has one.
    pub title: String,
    /// Rollout modification time in milliseconds since the Unix epoch. The
    /// frontend uses it to bind a fresh `codex` launch to the rollout it
    /// just created, before the first turn completes.
    pub modified_ms: u64,
}

/// Comment muis writes above the key it manages, so disabling standalone
/// mode only removes what muis added.
pub const STANDALONE_MARKER: &str = "# muis: standalone Codex mode";
/// Comment muis writes above the global `notify` entry it manages.
pub const NOTIFY_MARKER: &str = "# muis: codex notify hook";
/// Codex's feature flag for the shared `app-server` daemon (0.157+).
const STANDALONE_KEY: &str = "daemon_auto_start";
/// The same key spelled as a dotted root key.
const STANDALONE_DOTTED: &str = "features.daemon_auto_start";

/// Result of applying [`edit_standalone`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StandaloneEdit {
    /// The config changed and must be written back.
    Changed,
    /// `daemon_auto_start = false` is already in effect.
    AlreadyOn,
    /// Nothing muis added was present; the default (shared server) applies.
    AlreadyOff,
    /// The user explicitly set `daemon_auto_start = true`; left untouched.
    Conflict,
    /// Nothing was written (test mode, or no Codex home on this machine).
    Skipped,
}

/// Result of applying [`edit_notify`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum NotifyEdit {
    /// The notify entry changed and must be written back.
    Changed,
    /// The entry already points at muis's helper.
    Already,
    /// A different notifier owns `notify`; it was left untouched.
    Conflict,
}

/// What one automatic Codex integration pass did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Integration {
    pub path: String,
    /// The argv muis writes to `notify`.
    pub notify: Vec<String>,
    pub notify_edit: NotifyEdit,
    pub standalone: StandaloneEdit,
}

/// `$CODEX_HOME/config.toml` (`~/.codex/config.toml` by default).
pub fn config_path() -> Option<PathBuf> {
    home().map(|home| home.join("config.toml"))
}

/// Apply or remove muis's standalone-Codex key in `text`.
///
/// The key lives in Codex's own `[features]` table because it must cover
/// codex launched by the user, not only the `codex resume` lines muis types.
/// An explicit `daemon_auto_start = true` is reported as a conflict instead
/// of being overwritten silently.
pub fn edit_standalone(text: &str, enabled: bool) -> (String, StandaloneEdit) {
    let crlf = text.contains("\r\n");
    let lines: Vec<&str> = text.lines().collect();
    if enabled {
        edit_on(&lines, text, crlf)
    } else {
        edit_off(&lines, text, crlf)
    }
}

/// Read, edit, and atomically write the Codex config.
pub fn set_standalone(enabled: bool) -> Result<StandaloneEdit, String> {
    let path = config_path().ok_or("no CODEX_HOME, HOME, or USERPROFILE")?;
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("could not read {}: {e}", path.display())),
    };
    let (next, edit) = edit_standalone(&text, enabled);
    if edit != StandaloneEdit::Changed {
        return Ok(edit);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("could not create {}: {e}", parent.display()))?;
    }
    let temp = path.with_extension("toml.muis-tmp");
    fs::write(&temp, next).map_err(|e| format!("could not write {}: {e}", temp.display()))?;
    fs::rename(&temp, &path).map_err(|e| format!("could not replace {}: {e}", path.display()))?;
    Ok(edit)
}

/// Serialize muis's helper argv as the TOML array Codex execs directly.
fn notify_line(argv: &[String]) -> String {
    let json = serde_json::to_string(argv).unwrap_or_else(|_| "[]".into());
    format!("notify = {json}")
}

/// Apply or update muis's global `notify` entry in `text`.
///
/// `notify` must live at the root of `config.toml`; a bare key after a
/// `[table]` header belongs to that table and Codex ignores it (or fails to
/// parse it). The entry is inserted before the first table header. An
/// existing marker identifies muis's line, so it can be updated in place;
/// any other `notify` owner is reported as a conflict and left alone.
pub fn edit_notify(text: &str, argv: &[String]) -> (String, NotifyEdit) {
    let crlf = text.contains("\r\n");
    let normalized = if crlf {
        text.replace("\r\n", "\n")
    } else {
        text.to_string()
    };
    let mut lines: Vec<String> = normalized.split('\n').map(str::to_string).collect();
    if lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    let desired = notify_line(argv);
    let mut section: Option<String> = None;
    let mut first_table: Option<usize> = None;
    let mut i = 0;
    while i < lines.len() {
        if let Some(name) = header_of(&lines[i]) {
            if first_table.is_none() {
                first_table = Some(i);
            }
            section = Some(name.to_string());
            i += 1;
            continue;
        }
        let marker = lines[i].trim() == NOTIFY_MARKER;
        if marker {
            let owned = lines
                .get(i + 1)
                .and_then(|next| key_value(next))
                .is_some_and(|(key, _)| key == "notify" && section.is_none());
            if !owned {
                // Someone edited around our marker: never delete their work.
                return (text.to_string(), NotifyEdit::Conflict);
            }
            if lines[i + 1].trim() == desired {
                return (text.to_string(), NotifyEdit::Already);
            }
            lines[i + 1] = desired;
            return (rebuild(&lines, crlf), NotifyEdit::Changed);
        }
        if section.is_none() {
            if let Some((key, _)) = key_value(&lines[i]) {
                if key == "notify" {
                    return if lines[i].trim() == desired {
                        (text.to_string(), NotifyEdit::Already)
                    } else {
                        (text.to_string(), NotifyEdit::Conflict)
                    };
                }
            }
        }
        i += 1;
    }
    let at = first_table.unwrap_or(lines.len());
    if at == lines.len() && lines.last().is_some_and(|line| !line.trim().is_empty()) {
        lines.push(String::new());
    }
    let at = first_table.unwrap_or(lines.len());
    lines.insert(at, desired);
    lines.insert(at, NOTIFY_MARKER.to_string());
    if first_table.is_some() && !lines[at + 2].trim().is_empty() {
        lines.insert(at + 2, String::new());
    }
    (rebuild(&lines, crlf), NotifyEdit::Changed)
}

/// Configure Codex for muis in one idempotent pass: write the global
/// `notify` hook (turn completions and exact thread ids) and disable the
/// shared app-server daemon, so every tab's hook inherits that tab's
/// `MUIS_TAB_ID`. Existing foreign settings are never overwritten.
pub fn ensure_integration(argv: &[String]) -> Result<Integration, String> {
    let path = config_path().ok_or("no CODEX_HOME, HOME, or USERPROFILE")?;
    if let Some(dir) = path.parent() {
        if !dir.is_dir() {
            // No Codex on this machine; do not create a home just to hook it.
            return Ok(Integration {
                path: path.display().to_string(),
                notify: argv.to_vec(),
                notify_edit: NotifyEdit::Already,
                standalone: StandaloneEdit::Skipped,
            });
        }
    }
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("could not read {}: {e}", path.display())),
    };
    let (with_notify, notify_edit) = edit_notify(&text, argv);
    let (next, standalone) = edit_standalone(&with_notify, true);
    if next != text {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("could not create {}: {e}", parent.display()))?;
        }
        let temp = path.with_extension("toml.muis-tmp");
        fs::write(&temp, &next).map_err(|e| format!("could not write {}: {e}", temp.display()))?;
        fs::rename(&temp, &path)
            .map_err(|e| format!("could not replace {}: {e}", path.display()))?;
    }
    Ok(Integration {
        path: path.display().to_string(),
        notify: argv.to_vec(),
        notify_edit,
        standalone,
    })
}

fn edit_on(lines: &[&str], original: &str, crlf: bool) -> (String, StandaloneEdit) {
    let mut section: Option<String> = None;
    let mut features_at: Option<usize> = None;
    for (i, line) in lines.iter().enumerate() {
        if let Some(name) = header_of(line) {
            section = Some(name.to_string());
            if name == "features" {
                features_at = Some(i);
            }
            continue;
        }
        let Some((key, value)) = key_value(line) else {
            continue;
        };
        let in_features = section.as_deref() == Some("features");
        let dotted = section.is_none() && key == STANDALONE_DOTTED;
        if (in_features && key == STANDALONE_KEY) || dotted {
            return if bare_value(value) == "false" {
                (original.to_string(), StandaloneEdit::AlreadyOn)
            } else {
                (original.to_string(), StandaloneEdit::Conflict)
            };
        }
    }
    let mut out: Vec<String> = lines.iter().map(|line| line.to_string()).collect();
    match features_at {
        Some(i) => {
            out.insert(i + 1, STANDALONE_MARKER.to_string());
            out.insert(i + 2, format!("{STANDALONE_KEY} = false"));
        }
        None => {
            if out.last().is_some_and(|line| !line.trim().is_empty()) {
                out.push(String::new());
            }
            out.push("[features]".to_string());
            out.push(STANDALONE_MARKER.to_string());
            out.push(format!("{STANDALONE_KEY} = false"));
        }
    }
    (rebuild(&out, crlf), StandaloneEdit::Changed)
}

fn edit_off(lines: &[&str], original: &str, crlf: bool) -> (String, StandaloneEdit) {
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut removed = false;
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if line.trim() == STANDALONE_MARKER {
            let key_follows = lines.get(i + 1).is_some_and(|next| {
                key_value(next).is_some_and(|(key, value)| {
                    key == STANDALONE_KEY && bare_value(value) == "false"
                })
            });
            i += if key_follows { 2 } else { 1 };
            removed = true;
            continue;
        }
        out.push(line.to_string());
        i += 1;
    }
    if removed {
        (rebuild(&out, crlf), StandaloneEdit::Changed)
    } else {
        (original.to_string(), StandaloneEdit::AlreadyOff)
    }
}

/// A TOML table header's name, without brackets.
fn header_of(line: &str) -> Option<&str> {
    let text = line.trim();
    if text.starts_with('[') && text.ends_with(']') {
        Some(text[1..text.len() - 1].trim())
    } else {
        None
    }
}

/// A `key = value` line, ignoring comments and blank lines.
fn key_value(line: &str) -> Option<(&str, &str)> {
    let text = line.trim();
    if text.is_empty() || text.starts_with('#') {
        return None;
    }
    let (key, value) = text.split_once('=')?;
    Some((key.trim(), value.trim()))
}

/// The value without an inline comment or surrounding quotes.
fn bare_value(value: &str) -> &str {
    value
        .split('#')
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
}

fn rebuild(lines: &[String], crlf: bool) -> String {
    let eol = if crlf { "\r\n" } else { "\n" };
    let mut text = lines.join(eol);
    text.push_str(eol);
    text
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
    let titles = thread_titles();
    let mut files = Vec::new();
    collect(&root, &mut files, 0);
    // Newest file first: that is the order the restore resolver wants.
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.truncate(limit.max(1));
    files
        .into_iter()
        .filter_map(|(modified, path)| {
            let mut session = read_session(&path)?;
            session.modified_ms = modified
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
                .unwrap_or(0);
            session.title = titles.get(&session.id).cloned().unwrap_or_default();
            Some(session)
        })
        .collect()
}

/// Codex's own thread names. `session_index.jsonl` is append-only and a
/// later line for the same id wins, which is how a rename shows up.
fn thread_titles() -> std::collections::HashMap<String, String> {
    use std::collections::HashMap;
    let mut titles = HashMap::new();
    let Some(file) = home().map(|home| home.join("session_index.jsonl")) else {
        return titles;
    };
    let Ok(text) = fs::read_to_string(file) else {
        return titles;
    };
    for line in text.lines() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            // One malformed line must not hide the rest of the index.
            continue;
        };
        let id = value
            .get("id")
            .or_else(|| value.get("thread_id"))
            .or_else(|| value.get("session_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let title = value
            .get("thread_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if valid_session_id(id) && !title.is_empty() {
            titles.insert(id.to_string(), title.to_string());
        }
    }
    titles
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
    if let Some(mut session) = parse_session_meta(&line) {
        session.title = String::new();
        session.modified_ms = 0;
        return Some(session);
    }
    // A truncated or older rollout may not have a usable first line; the
    // filename still carries the id, but without a cwd it can only be used
    // by a latched id.
    id_from_filename(path).map(|id| Session {
        id,
        directory: String::new(),
        title: String::new(),
        modified_ms: 0,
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
    Some(Session {
        id,
        directory,
        title: String::new(),
        modified_ms: 0,
    })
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
                title: String::new(),
                modified_ms: 0,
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

    #[test]
    fn standalone_mode_writes_into_an_existing_features_table() {
        let before = "model = \"gpt\"\n\n[features]\nweb_search = true\n\n[mcp_servers.muis]\ncommand = \"muis-mcp\"\n";
        let (after, edit) = edit_standalone(before, true);
        assert_eq!(edit, StandaloneEdit::Changed);
        assert_eq!(
            after,
            "model = \"gpt\"\n\n[features]\n# muis: standalone Codex mode\ndaemon_auto_start = false\nweb_search = true\n\n[mcp_servers.muis]\ncommand = \"muis-mcp\"\n"
        );
        // Enabling again is a no-op, not a duplicate key.
        assert_eq!(
            edit_standalone(&after, true),
            (after.clone(), StandaloneEdit::AlreadyOn)
        );
    }

    #[test]
    fn standalone_mode_appends_a_features_table_when_missing() {
        let (after, edit) = edit_standalone("model = \"gpt\"\n", true);
        assert_eq!(edit, StandaloneEdit::Changed);
        assert_eq!(
            after,
            "model = \"gpt\"\n\n[features]\n# muis: standalone Codex mode\ndaemon_auto_start = false\n"
        );
    }

    #[test]
    fn standalone_mode_never_overrides_an_explicit_true() {
        let before = "[features]\ndaemon_auto_start = true\n";
        assert_eq!(
            edit_standalone(before, true),
            (before.to_string(), StandaloneEdit::Conflict)
        );
        let dotted = "features.daemon_auto_start = true\n";
        assert_eq!(
            edit_standalone(dotted, true),
            (dotted.to_string(), StandaloneEdit::Conflict)
        );
    }

    #[test]
    fn standalone_mode_accepts_an_already_disabled_dotted_key() {
        let before = "features.daemon_auto_start = false\n";
        assert_eq!(
            edit_standalone(before, true),
            (before.to_string(), StandaloneEdit::AlreadyOn)
        );
    }

    #[test]
    fn disabling_removes_only_the_marked_key() {
        let before = "model = \"gpt\"\n\n[features]\n# muis: standalone Codex mode\ndaemon_auto_start = false\nweb_search = true\n";
        let (after, edit) = edit_standalone(before, false);
        assert_eq!(edit, StandaloneEdit::Changed);
        assert_eq!(after, "model = \"gpt\"\n\n[features]\nweb_search = true\n");
        assert_eq!(
            edit_standalone(&after, false),
            (after.clone(), StandaloneEdit::AlreadyOff)
        );
    }

    #[test]
    fn disabling_leaves_a_users_own_daemon_key_alone() {
        let before = "[features]\ndaemon_auto_start = false\n";
        assert_eq!(
            edit_standalone(before, false),
            (before.to_string(), StandaloneEdit::AlreadyOff)
        );
    }

    #[test]
    fn standalone_edits_preserve_crlf_line_endings() {
        let before = "model = \"gpt\"\r\n";
        let (after, edit) = edit_standalone(before, true);
        assert_eq!(edit, StandaloneEdit::Changed);
        assert!(after.contains("\r\n[features]\r\n# muis: standalone Codex mode\r\n"));
        assert!(!after.replace("\r\n", "").contains('\n'));
    }

    fn helper() -> Vec<String> {
        vec![
            "/usr/bin/muis-notify".into(),
            "--body".into(),
            "done".into(),
        ]
    }

    #[test]
    fn notify_is_inserted_at_the_root_before_the_first_table() {
        // A bare key after `[tui]` would belong to that table and never fire.
        let before = "[tui]\nscreen_reader_detection_done = true\n\n[projects.\"/x\"]\ntrust_level = \"trusted\"\n";
        let (after, edit) = edit_notify(before, &helper());
        assert_eq!(edit, NotifyEdit::Changed);
        assert_eq!(
            after,
            "# muis: codex notify hook\nnotify = [\"/usr/bin/muis-notify\",\"--body\",\"done\"]\n\n[tui]\nscreen_reader_detection_done = true\n\n[projects.\"/x\"]\ntrust_level = \"trusted\"\n"
        );
        // A second pass is a no-op.
        assert_eq!(
            edit_notify(&after, &helper()),
            (after.clone(), NotifyEdit::Already)
        );
    }

    #[test]
    fn a_foreign_notify_entry_is_never_replaced() {
        let before = "notify = [\"/usr/bin/other\"]\n";
        assert_eq!(
            edit_notify(before, &helper()),
            (before.to_string(), NotifyEdit::Conflict)
        );
    }

    #[test]
    fn the_marked_notify_entry_is_updated_in_place() {
        let before = "# muis: codex notify hook\nnotify = [\"/old/muis-notify\",\"--body\",\"done\"]\n\n[tui]\n";
        let (after, edit) = edit_notify(before, &helper());
        assert_eq!(edit, NotifyEdit::Changed);
        assert_eq!(
            after,
            "# muis: codex notify hook\nnotify = [\"/usr/bin/muis-notify\",\"--body\",\"done\"]\n\n[tui]\n"
        );
    }

    #[test]
    fn an_empty_config_gets_both_notify_and_standalone() {
        let (with_notify, notify_edit) = edit_notify("", &helper());
        assert_eq!(notify_edit, NotifyEdit::Changed);
        let (after, standalone) = edit_standalone(&with_notify, true);
        assert_eq!(standalone, StandaloneEdit::Changed);
        assert_eq!(
            after,
            "# muis: codex notify hook\nnotify = [\"/usr/bin/muis-notify\",\"--body\",\"done\"]\n\n[features]\n# muis: standalone Codex mode\ndaemon_auto_start = false\n"
        );
    }
}
