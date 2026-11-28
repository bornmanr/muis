//! `muis-notify`: send a notification to a running muis window.
//!
//! Point hook-only tools at this binary, e.g. Aider's
//! `--notifications-command "muis-notify --title Aider --body 'ready'"`,
//! a Claude Code `Notification` hook, or Codex's `notify = [...]`.
//!
//! `--running` is the other direction: it reports that the agent in this tab
//! picked the work back up, so the tab's waiting mark goes without raising a
//! new alert. opencode's plugin sends it when a turn starts.
//!
//! The target socket and tab default to the `MUIS_SOCKET` and `MUIS_TAB_ID`
//! environment variables, which muis injects into every pty, so a plain
//! `muis-notify --body "done"` from a shell inside muis just works.

use muis_core::notify::{self, ActivityRequest, AgentSessionRequest, NotifyRequest};

const USAGE: &str = "\
usage: muis-notify --body TEXT [--title TEXT] [--tab ID] [--session ID]
                   [--urgency 0|1|2] [--socket NAME]
       muis-notify --running [--tab ID] [--session ID] [--socket NAME]

Sends a desktop notification to a running muis window. --running instead
reports that the agent resumed, which clears the tab's waiting mark.
Defaults for --socket and --tab come from the MUIS_SOCKET and MUIS_TAB_ID
environment variables, which muis sets inside its terminals. --session
routes the request to the tab showing that opencode session, which is the
only reliable route for hooks running in a shared opencode server.";

#[derive(Debug, Default, PartialEq, Eq)]
struct Cli {
    title: Option<String>,
    body: Option<String>,
    tab_id: Option<String>,
    urgency: Option<u8>,
    socket: Option<String>,
    session: Option<String>,
    running: bool,
    payload: Option<String>,
}

/// Codex appends one JSON object as the final positional argument.
fn codex_turn(payload: &str) -> Option<AgentSessionRequest> {
    let value: serde_json::Value = serde_json::from_str(payload).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("agent-turn-complete") {
        return None;
    }
    let id = value.get("thread-id").and_then(|v| v.as_str())?;
    if !muis_core::codex::valid_session_id(id) {
        return None;
    }
    let directory = value
        .get("cwd")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    Some(AgentSessionRequest::for_agent(
        "codex",
        Some(id.to_string()),
        directory,
        None,
    ))
}

fn parse_args(args: impl Iterator<Item = String>) -> Result<Cli, String> {
    let mut cli = Cli::default();
    let mut args = args;
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or_else(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--title" => cli.title = Some(value()?),
            "--body" => cli.body = Some(value()?),
            "--tab" => cli.tab_id = Some(value()?),
            "--socket" => cli.socket = Some(value()?),
            "--session" => cli.session = Some(value()?),
            "--running" => cli.running = true,
            "--urgency" => {
                let urgency: u8 = value()?
                    .parse()
                    .map_err(|_| "--urgency must be 0, 1, or 2".to_string())?;
                if urgency > 2 {
                    return Err("--urgency must be 0, 1, or 2".to_string());
                }
                cli.urgency = Some(urgency);
            }
            other if other.starts_with('-') => {
                return Err(format!("unknown argument: {other}"));
            }
            // Codex appends its event JSON as a positional argument; keep it
            // so the same hook can also report the exact session id, and
            // ignore any other positionals.
            other => {
                if other.starts_with('{') {
                    cli.payload = Some(other.to_string());
                }
            }
        }
    }
    Ok(cli)
}

/// Entrypoint: parse `std::env::args()` without the program name.
pub fn run() -> i32 {
    run_with(std::env::args().skip(1))
}

/// Run with an explicit argument list (without the program name). The
/// standalone binary passes `args().skip(1)`; a single-binary build passes
/// the arguments after its `--muis-notify` mode flag.
pub fn run_with(args: impl IntoIterator<Item = String>) -> i32 {
    let args: Vec<String> = args.into_iter().collect();
    if args.iter().any(|a| a == "-h" || a == "--help") {
        println!("{USAGE}");
        return 0;
    }

    let cli = match parse_args(args.into_iter()) {
        Ok(cli) => cli,
        Err(e) => {
            eprintln!("muis-notify: {e}\n{USAGE}");
            return 2;
        }
    };
    if !cli.running && cli.body.is_none() {
        eprintln!("muis-notify: --body is required\n{USAGE}");
        return 2;
    }

    let socket = cli
        .socket
        .or_else(|| std::env::var("MUIS_SOCKET").ok())
        .unwrap_or_else(notify::socket_name);
    let tab_id = cli.tab_id.or_else(|| std::env::var("MUIS_TAB_ID").ok());
    let codex = cli.payload.as_deref().and_then(codex_turn);

    let sent = if cli.running {
        notify::send_activity(&socket, &ActivityRequest::running(tab_id, cli.session))
    } else {
        let req = NotifyRequest {
            title: cli.title,
            body: cli.body.unwrap_or_default(),
            tab_id: tab_id.clone(),
            urgency: cli.urgency,
            session: cli.session,
        };
        let sent = notify::send(&socket, &req);
        // The same Codex hook that raised the toast also names the exact
        // thread, so the tab can resume it after a restart.
        if sent.is_ok() {
            if let Some(mut turn) = codex {
                turn.tab_id = tab_id;
                let _ = notify::send_agent(&socket, &turn);
            }
        }
        sent
    };

    match sent {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("muis-notify: could not reach muis (socket {socket}): {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> std::vec::IntoIter<String> {
        list.iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>()
            .into_iter()
    }

    #[test]
    fn parses_all_flags() {
        let cli = parse_args(args(&[
            "--title",
            "Build",
            "--body",
            "done",
            "--tab",
            "t1",
            "--urgency",
            "2",
            "--socket",
            "s",
        ]))
        .unwrap();
        assert_eq!(
            cli,
            Cli {
                title: Some("Build".into()),
                body: Some("done".into()),
                tab_id: Some("t1".into()),
                urgency: Some(2),
                socket: Some("s".into()),
                session: None,
                running: false,
                payload: None,
            }
        );
    }

    #[test]
    fn rejects_missing_value_unknown_flag_and_bad_urgency() {
        assert!(parse_args(args(&["--body"])).is_err());
        assert!(parse_args(args(&["--nope"])).is_err());
        assert!(parse_args(args(&["--body", "x", "--urgency", "9"])).is_err());
    }

    #[test]
    fn running_needs_no_body() {
        let cli = parse_args(args(&["--running", "--tab", "t1"])).unwrap();
        assert!(cli.running);
        assert_eq!(cli.tab_id.as_deref(), Some("t1"));
        assert_eq!(cli.body, None);
    }

    #[test]
    fn parses_the_session_route() {
        let cli = parse_args(args(&["--body", "done", "--session", "ses_abc"])).unwrap();
        assert_eq!(cli.session.as_deref(), Some("ses_abc"));
    }

    #[test]
    fn body_only_is_enough() {
        assert_eq!(
            parse_args(args(&["--body", "hi"])).unwrap().body.as_deref(),
            Some("hi")
        );
    }

    #[test]
    fn keeps_the_codex_payload_but_rejects_unknown_flags() {
        // Codex passes its event JSON as a positional argument.
        let cli = parse_args(args(&[
            "--body",
            "done",
            r#"{"type":"agent-turn-complete","thread-id":"01a120a6-e4a2-7440-ac83-f3bbbc58f4fa"}"#,
        ]))
        .unwrap();
        assert_eq!(cli.body.as_deref(), Some("done"));
        assert!(cli.payload.is_some());
        assert!(parse_args(args(&["--nope"])).is_err());
    }

    #[test]
    fn codex_turn_reports_only_a_valid_thread_id() {
        let payload = r#"{"type":"agent-turn-complete","thread-id":"01a120a6-e4a2-7440-ac83-f3bbbc58f4fa","cwd":"/home/me/p"}"#;
        let req = codex_turn(payload).unwrap();
        assert_eq!(req.agent.as_deref(), Some("codex"));
        assert_eq!(
            req.session.as_deref(),
            Some("01a120a6-e4a2-7440-ac83-f3bbbc58f4fa")
        );
        assert_eq!(req.directory.as_deref(), Some("/home/me/p"));
        assert!(codex_turn(r#"{"type":"agent-turn-complete","thread-id":"nope"}"#).is_none());
        assert!(codex_turn(
            r#"{"type":"other","thread-id":"01a120a6-e4a2-7440-ac83-f3bbbc58f4fa"}"#
        )
        .is_none());
    }
}
