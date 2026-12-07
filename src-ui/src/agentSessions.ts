/**
 * Resolving a terminal tab to the exact agent session it should resume.
 *
 * opencode reports the session currently on screen through its TUI plugin
 * (the only reliable source across `/new` and `/resume`); the server plugin
 * and the terminal title are fallbacks. Codex reports its thread id in the
 * `notify` payload, and the host lists rollouts for tabs that never finished
 * a turn. Everything here is pure so the restore rules stay testable without
 * any agent installed.
 */
import type { Tab, Workspace } from "./sessions";

/** One agent session, as listed by the host for its agent kind. */
export interface AgentSessionInfo {
  id: string;
  title: string;
  directory: string;
  /** opencode's project id; absent for non-opencode listings. */
  projectId?: string;
  /** Codex rollout mtime (ms since epoch); absent for opencode listings. */
  modified?: number;
}

/** Agents muis can resume exactly. */
export type AgentKind = "opencode" | "codex" | "claude";

export function isAgentKind(value: unknown): value is AgentKind {
  return value === "opencode" || value === "codex" || value === "claude";
}

/** Codex and Claude use UUID session ids. */
export function isUuidSessionId(id: string | null | undefined): id is string {
  return (
    typeof id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  );
}

/** True when `id` is safe to write into a shell for this agent. */
export function validSessionIdFor(kind: AgentKind, id: string | null | undefined): id is string {
  return kind === "opencode" ? validSessionId(id) : isUuidSessionId(id);
}

/** The agent behind an id when the report predates the kind field. */
export function inferAgentKind(id: string | null | undefined): AgentKind | null {
  if (validSessionId(id)) return "opencode";
  if (isUuidSessionId(id)) return "codex";
  return null;
}

/** The agent a tab is resuming, from the stored kind or the id shape. */
export function agentKindOf(
  tab: Pick<Tab, "agentKind" | "agentSession">,
): AgentKind | null {
  if (isAgentKind(tab.agentKind)) return tab.agentKind;
  return inferAgentKind(tab.agentSession);
}

/**
 * Bind a tab to the agent that names itself in its own terminal report.
 *
 * Codex writes `OSC 7501;state=…:app=codex` and Claude-style hooks may name
 * themselves too. That report comes from the tab's own pty, so it is the
 * earliest trustworthy answer even on shells whose OSC 133 markers carry no
 * command text (fish on Veldmuis), where nothing else binds the tab until a
 * turn completes. A session id that belongs to another agent is dropped
 * rather than reused.
 */
export function bindReportedAgent(
  tab: Pick<Tab, "agentKind" | "agentSession" | "agentSessionDir" | "agentTitle">,
  agent: string | null | undefined,
): boolean {
  if (!isAgentKind(agent)) return false;
  if (agentKindOf(tab) === agent && tab.agentKind === agent) return false;
  if (tab.agentSession && !validSessionIdFor(agent, tab.agentSession)) {
    delete tab.agentSession;
    delete tab.agentSessionDir;
    delete tab.agentTitle;
  }
  tab.agentKind = agent;
  return true;
}

/**
 * Whether the tab should read the agent's short name until its conversation
 * title arrives. A recognised `codex`/`claude` command always qualifies; a
 * tab bound by the agent's own live report qualifies even when the shell
 * never reported the command line.
 */
export function wantsAgentFallback(
  kind: AgentKind | null,
  cmd: string | null | undefined,
  manual: boolean | undefined,
  agentTitle: string | null | undefined,
): boolean {
  if (manual || agentTitle?.trim()) return false;
  if (kind !== "codex" && kind !== "claude") return false;
  const launched = agentCommandKind(cmd);
  return launched === kind || launched === null;
}

/**
 * Normalize a path for comparison: forward slashes, no trailing slash, and
 * an upper-case drive letter (Windows does not care about its case).
 * `C:\Users\Me\` and `c:/users/me` compare equal through `sameDir`.
 */
export function normalizeDir(p: string | null | undefined): string {
  if (!p) return "";
  let s = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:/.test(s)) s = `${s[0]!.toUpperCase()}${s.slice(1)}`;
  return s || "/";
}

/** True for `C:/...` and `//server/share` paths. */
export function isWindowsPath(p: string | null | undefined): boolean {
  if (!p) return false;
  return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
}

/** True when two directories are the same path (not parent/child). */
export function sameDir(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeDir(a);
  const y = normalizeDir(b);
  if (!x || !y) return false;
  if (isWindowsPath(x) && isWindowsPath(y)) return x.toLowerCase() === y.toLowerCase();
  return x === y;
}

/** True when two directories are equal or one contains the other. */
export function dirsCompatible(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const x = normalizeDir(a);
  const y = normalizeDir(b);
  if (!x || !y) return false;
  // Windows paths are case-insensitive; Linux paths are not.
  const left = isWindowsPath(x) && isWindowsPath(y) ? x.toLowerCase() : x;
  const right = isWindowsPath(x) && isWindowsPath(y) ? y.toLowerCase() : y;
  if (left === right) return true;
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/**
 * The opencode project a tab belongs to, inferred from its session list.
 * `opencode session list` is scoped to the project of the directory it runs
 * in, so every listed session belongs to the tab's project. A session still
 * under the tab's cwd is preferred; when the tab's session has been moved
 * into a worktree, the single project id in the list is still the tab's.
 */
export function projectIdForTab(
  sessions: readonly AgentSessionInfo[],
  cwd: string,
): string | null {
  const local = sessions.find((s) => s.projectId && dirsCompatible(s.directory, cwd));
  if (local?.projectId) return local.projectId;
  const ids = new Set(
    sessions.map((s) => s.projectId).filter((id): id is string => Boolean(id)),
  );
  return ids.size === 1 ? [...ids][0]! : null;
}

/**
 * True when a listed session belongs to the tab. opencode can move a session
 * into a git worktree of the same project, which makes its directory a
 * sibling of the tab's cwd rather than a parent or child; the shared project
 * id still identifies it. A session from another project never matches.
 */
export function sessionBelongsToTab(
  session: AgentSessionInfo,
  cwd: string,
  projectId: string | null,
): boolean {
  if (dirsCompatible(session.directory, cwd)) return true;
  return Boolean(projectId && session.projectId === projectId);
}

/** Only ids muis is willing to write into a shell. */
export function validSessionId(id: string | null | undefined): id is string {
  return typeof id === "string" && /^ses_[A-Za-z0-9]+$/.test(id);
}

/** Fields a tab gains when it latches a reported agent session. */
export interface AgentSessionPatch {
  agentKind: AgentKind;
  agentSession: string;
  agentSessionDir?: string;
}

/**
 * Decide whether to latch a reported session id onto a tab. A report that
 * carries a directory must point at the tab's directory, so an id from
 * another project never latches. A directory-less report is accepted: the
 * TUI plugin's route only carries the id, and it is by definition this tab.
 *
 * `direct` marks a report delivered by a hook running inside the tab's own
 * pty. Such a report is authoritative even after `Set-Location`, so its
 * directory is stored as the agent cwd while the shell cwd stays untouched.
 * Global discovery stays scoped and must not pass `direct`.
 */
export function latchPatch(
  tab: Pick<Tab, "agentKind" | "agentSession" | "agentSessionDir" | "cwd">,
  id: string | null | undefined,
  dir: string | null | undefined,
  agent?: string | null,
  direct = false,
): AgentSessionPatch | null {
  const kind = isAgentKind(agent) ? agent : inferAgentKind(id);
  if (!kind || !validSessionIdFor(kind, id)) return null;
  const directory = dir?.trim() || undefined;
  if (directory && !direct && !dirsCompatible(directory, tab.cwd)) return null;
  const sameSession = tab.agentSession === id;
  const sameKind = agentKindOf(tab) === kind;
  const sameDir = !directory || sameDirOrCompat(tab.agentSessionDir, directory);
  if (sameSession && sameKind && sameDir) return null;
  return {
    agentKind: kind,
    agentSession: id,
    ...(directory ? { agentSessionDir: directory } : {}),
  };
}

function sameDirOrCompat(a: string | null | undefined, b: string | null | undefined): boolean {
  return sameDir(a, b) || normalizeDir(a) === normalizeDir(b);
}

/** argv0 wrappers that do not change which program actually runs. */
const WRAPPERS = new Set(["sudo", "command", "exec", "env", "nice", "time", "doas", "nohup"]);

/** Package runners that execute the agent named later in the line. */
const RUNNERS = new Set(["npx", "bunx", "pnpm", "yarn", "npm"]);

/**
 * Split a shell command line into words without losing quoted paths. Windows
 * paths keep their backslashes, and an unterminated quote still yields the
 * text typed so far (the line may be captured before the closing quote).
 */
export function splitCommandLine(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of cmd.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      started = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) out.push(cur);
      cur = "";
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** Program basename without a Windows executable suffix or npm scope. */
function programName(cmd: string): string {
  const base = (cmd.split(/[\\/]/).pop() ?? "").replace(/\.(exe|cmd|bat|ps1)$/i, "");
  return base.replace(/^@[^/\\]+[\\/]/, "").toLowerCase();
}

/**
 * True when a shell command line launches opencode (possibly through a
 * wrapper or leading assignments). Only the launched program is considered,
 * so `cat opencode.log` does not match.
 */
export function isOpencodeCommand(cmd: string | null | undefined): boolean {
  return agentCommandKind(cmd) === "opencode";
}

/** The agent a command line launches, after wrappers and package runners. */
export function agentCommandKind(cmd: string | null | undefined): AgentKind | null {
  if (!cmd) return null;
  const tokens = splitCommandLine(cmd);
  let i = 0;
  let runner = false;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || WRAPPERS.has(t.toLowerCase()) || t.startsWith("-")) {
      i++;
      continue;
    }
    const prog = programName(t);
    if (runner) {
      // `npx --yes @openai/codex`, `npm exec -- codex`, `pnpm dlx codex`…
      // Flags and their values are skipped by basename: the first token that
      // names an agent wins.
      if (prog === "opencode") return "opencode";
      if (prog === "codex") return "codex";
      if (prog === "claude") return "claude";
      i++;
      continue;
    }
    if (RUNNERS.has(prog)) {
      // npx/bunx always execute; the package managers only do so through
      // their exec/dlx subcommand. `npm install codex` is not a launch.
      const next = tokens[i + 1]?.toLowerCase();
      if (prog === "npx" || prog === "bunx" || next === "exec" || next === "dlx" || next === "x") {
        runner = true;
        i++;
        continue;
      }
      break;
    }
    if (prog === "opencode") return "opencode";
    if (prog === "codex") return "codex";
    if (prog === "claude") return "claude";
    // `cmd /c codex`, `powershell -Command codex`, `sh -c "codex"`.
    if (prog === "cmd" || prog === "powershell" || prog === "pwsh" || prog === "sh" || prog === "bash" || prog === "zsh" || prog === "fish") {
      const flag = tokens.slice(i + 1).findIndex((arg) => /^\/[ck]$/i.test(arg) || /^-[cC]$/.test(arg) || arg === "-Command" || arg === "-CommandWithArgs");
      if (flag >= 0) {
        const rest = tokens.slice(i + 1 + flag + 1);
        const nested = agentCommandKind(rest.join(" "));
        if (nested) return nested;
      }
    }
    // Only argv0 (after wrappers/runners) decides; `echo codex` is not codex.
    break;
  }
  return null;
}

/**
 * The tab a notification or activity report belongs to.
 *
 * The opencode server plugin runs inside the shared `opencode serve`
 * process, so the `MUIS_TAB_ID` it inherits names whichever tab started that
 * server — often long gone. The session id it carries is authoritative, so
 * that wins; the tab id is only a fallback for hooks that run in the tab's
 * own pty (Codex, Claude, Aider).
 */
export function tabForReport(
  workspaces: ReadonlyArray<Workspace>,
  tabId: string | null | undefined,
  session: string | null | undefined,
): Tab | undefined {
  const tabs = workspaces.flatMap((w) => w.tabs);
  const byId = tabId ? tabs.find((t) => t.id === tabId) : undefined;
  if (inferAgentKind(session) === null) return byId;
  if (byId?.agentSession === session) return byId;
  return tabs.find((t) => t.agentSession === session) ?? byId;
}

export type AgentReportResult = "ignored" | "latched" | "cleared";

/**
 * Apply one `muis-agent` report to the store. Returns what changed so the
 * caller knows whether to persist. A null/undefined session clears the tab
 * (opencode moved to its home screen); an unknown tab is ignored.
 */
export function applyAgentReport(
  workspaces: ReadonlyArray<Workspace>,
  tabId: string,
  session: string | null | undefined,
  dir: string | null | undefined,
  agent?: string | null,
  direct = false,
): AgentReportResult {
  const ws = workspaces.find((w) => w.tabs.some((t) => t.id === tabId));
  const tab = ws?.tabs.find((t) => t.id === tabId);
  if (!tab) return "ignored";
  if (session === null || session === undefined) {
    if (!tab.agentSession && !tab.agentSessionDir && !tab.agentTitle && !tab.agentKind) {
      return "ignored";
    }
    delete tab.agentSession;
    delete tab.agentSessionDir;
    delete tab.agentTitle;
    delete tab.agentKind;
    return "cleared";
  }
  const patch = latchPatch(tab, session, dir, agent, direct);
  if (!patch) return "ignored";
  if (tab.agentSession !== patch.agentSession) delete tab.agentSessionDir;
  tab.agentKind = patch.agentKind;
  tab.agentSession = patch.agentSession;
  if (patch.agentSessionDir) tab.agentSessionDir = patch.agentSessionDir;
  return "latched";
}

/**
 * Whether a finished command means an agent left the tab. Only a real
 * shell-reported end (OSC 133) counts: the idle fallback can fire during a
 * long model turn and must never clear a live session.
 */
export function shouldClearAgentOnCommandEnd(
  sawOsc: boolean,
  cmd: string | null | undefined,
): boolean {
  return sawOsc && agentCommandKind(cmd) !== null;
}

/** The opencode session title behind a tab label ("OC | <title>"). */
export function opencodeTitleFromLabel(label: string): string {
  return label
    .replace(/^OC\s*\|\s*/, "")
    .replace(/[.…\u2026]+\s*$/, "")
    .trim();
}

/** True when an OSC title came from opencode's session route. */
export function isOpencodeTitle(label: string): boolean {
  return /^OC\s*\|/.test(label);
}

/**
 * Best session for a restored tab, from opencode's session list: scoped to
 * the tab's project (including worktrees it was moved into), exact title
 * match first, then prefix match (the tab label may be truncated). Most
 * recently listed wins ties.
 */
export function pickSessionByTitle(
  sessions: AgentSessionInfo[],
  label: string,
  cwd: string,
  projectId: string | null = projectIdForTab(sessions, cwd),
): string | null {
  const want = opencodeTitleFromLabel(label).toLowerCase();
  if (!want) return null;
  const pool = sessions.filter((s) => sessionBelongsToTab(s, cwd, projectId));
  if (pool.length === 0) return null;
  const norm = (s: AgentSessionInfo) => s.title.trim().toLowerCase();
  let matches = pool.filter((s) => norm(s) === want);
  if (matches.length === 0) matches = pool.filter((s) => norm(s).startsWith(want));
  return matches[0]?.id ?? null;
}

/** The command that resumes one exact opencode session. */
export function opencodeResume(id: string): string {
  return `opencode --session ${id}`;
}

/** The command that resumes one exact codex session. */
export function codexResume(id: string): string {
  // muis writes `daemon_auto_start = false` into Codex's config, but the
  // explicit flag keeps per-tab binding correct even if the user chose the
  // shared daemon (where hooks inherit another tab's MUIS_TAB_ID).
  return `codex --no-daemon resume ${id}`;
}

/** The fallback when the tab has no latched id yet. */
export function codexResumeLast(): string {
  return "codex --no-daemon resume --last";
}

/**
 * True when a shell-reported command is the resume line muis injected while
 * restoring a tab. Starting it is not new work by the user: the tab is
 * picking its session back up and must keep its waiting mark.
 */
export function isInjectedResume(
  injected: string | null | undefined,
  cmd: string | null | undefined,
): boolean {
  const a = injected?.trim();
  const b = cmd?.trim();
  return !!a && a === b;
}

/**
 * True when a submitted command resumes an existing agent session rather
 * than starting a new one. Inside an agent tab, `codex` opens a brand-new
 * chat: the old latched id must go, or a restart would resume the previous
 * conversation instead of the one on screen.
 */
export function isAgentResumeCommand(
  kind: AgentKind,
  cmd: string | null | undefined,
): boolean {
  if (!cmd) return false;
  const words = splitCommandLine(cmd).map((word) => word.toLowerCase());
  if (kind === "codex") return words.includes("resume");
  if (kind === "opencode") return words.includes("--session") || words.includes("-s");
  if (kind === "claude") return words.includes("--resume") || words.includes("-r");
  return false;
}

/**
 * Best codex session for a restored tab: the newest session in the tab's
 * directory that no other tab has claimed. An exact directory match wins over
 * a parent/child match, and siblings get different sessions instead of all
 * resuming the newest one.
 */
export function pickCodexSession(
  sessions: AgentSessionInfo[],
  cwd: string,
  claimed: ReadonlySet<string> = new Set(),
): string | null {
  const usable = sessions.filter((s) => isUuidSessionId(s.id) && !claimed.has(s.id));
  const exact = usable.find((s) => sameDir(s.directory, cwd));
  if (exact) return exact.id;
  for (const s of usable) {
    if (dirsCompatible(s.directory, cwd)) return s.id;
  }
  return null;
}

/**
 * The rollout a fresh Codex chat just created in `cwd`: the newest unclaimed
 * same-directory session modified at or after the launch marker.
 *
 * Codex writes the rollout when the first turn starts, so this binds an exact
 * thread id as soon as there is a chat to resume, before that turn finishes.
 * When several tabs in one folder start together the newest wins; a later
 * `notify` payload corrects any mistaken guess. `null` means no fresh rollout
 * was found yet (for example, a brand-new TUI with no prompt submitted).
 */
export function pickNewCodexSession(
  sessions: AgentSessionInfo[],
  cwd: string,
  launchedAt: number,
  claimed: ReadonlySet<string> = new Set(),
): string | null {
  // File mtimes and the frontend clock can disagree by a second or two.
  const since = launchedAt - 2000;
  const fresh = sessions
    .filter((s) => isUuidSessionId(s.id) && !claimed.has(s.id))
    .filter((s) => sameDir(s.directory, cwd) && (s.modified ?? 0) >= since)
    .sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
  return fresh[0]?.id ?? null;
}

/**
 * The codex session a restored tab should resume. A latched UUID is exact
 * and authoritative (codex looks it up across all folders). Without one,
 * fall back to the newest unclaimed session for the tab's directory.
 */
export function resolveCodexSession(
  tab: Pick<Tab, "agentKind" | "agentSession" | "cwd">,
  sessions: AgentSessionInfo[],
  claimed: ReadonlySet<string> = new Set(),
): string | null {
  if (agentKindOf(tab) !== "codex") return null;
  if (isUuidSessionId(tab.agentSession) && !claimed.has(tab.agentSession)) {
    return tab.agentSession;
  }
  return pickCodexSession(sessions, tab.cwd, claimed);
}

/** Result of planning one tab's codex restore. */
export type CodexRestorePlan =
  | { status: "exact" | "inferred"; id: string }
  | { status: "ambiguous"; candidates: AgentSessionInfo[] }
  | { status: "deleted"; id: string }
  | { status: "missing" }
  | { status: "unavailable" };

/**
 * Plan a codex restore without silently substituting a different chat.
 *
 * `reserved` holds every id another tab owns. `sessions === null` means the
 * host could not list rollouts at all: only then may a tab trust an exact
 * latched id, and `--last` stays a one-per-directory fallback. When the list
 * is live, a stored id missing from it is deleted, not "probably fine". More
 * than one matching chat for an id-less tab is ambiguous and needs a user
 * choice.
 */
export function planCodexRestore(
  tab: Pick<Tab, "agentKind" | "agentSession" | "agentSessionDir" | "cwd">,
  sessions: AgentSessionInfo[] | null,
  reserved: ReadonlySet<string> = new Set(),
): CodexRestorePlan {
  if (agentKindOf(tab) !== "codex") return { status: "missing" };
  const own = isUuidSessionId(tab.agentSession) ? tab.agentSession : null;
  if (sessions === null) {
    return own ? { status: "exact", id: own } : { status: "unavailable" };
  }
  const live = (id: string) => sessions.some((s) => s.id === id && isUuidSessionId(s.id));
  if (own) {
    // The stored id is the user's exact choice even when another tab's saved
    // data got corrupted; `reserved` only stops inference from stealing it.
    if (live(own)) return { status: "exact", id: own };
    return { status: "deleted", id: own };
  }
  const usable = sessions.filter((s) => isUuidSessionId(s.id) && !reserved.has(s.id));
  const exact = usable.filter((s) => sameDir(s.directory, tab.cwd));
  if (exact.length === 1) return { status: "inferred", id: exact[0]!.id };
  if (exact.length > 1) return { status: "ambiguous", candidates: exact };
  const near = usable.filter((s) => dirsCompatible(s.directory, tab.cwd));
  if (near.length === 1) return { status: "inferred", id: near[0]!.id };
  if (near.length > 1) return { status: "ambiguous", candidates: near };
  return { status: "missing" };
}

/** Every exact id saved on any tab, so first-pass inference cannot steal it. */
export function reservedSessionIds(
  workspaces: ReadonlyArray<{ tabs: ReadonlyArray<Tab> }>,
): Set<string> {
  const ids = new Set<string>();
  for (const ws of workspaces) {
    for (const tab of ws.tabs) {
      if (isUuidSessionId(tab.agentSession)) ids.add(tab.agentSession);
    }
  }
  return ids;
}

/** The conversation title codex recorded for one thread. */
export function codexTitleFor(sessions: AgentSessionInfo[], id: string | null | undefined): string {
  if (!id) return "";
  return sessions.find((s) => s.id === id)?.title?.trim() ?? "";
}

/** A short label for a codex tab that has no conversation title yet. */
export function codexFallbackTitle(kind: AgentKind | null): string {
  return kind === "codex" ? "Codex" : kind === "claude" ? "Claude" : "Agent";
}

/**
 * The session a restored opencode tab should resume, or null to leave it as
 * a plain shell. Only sessions present in the live list for this project are
 * eligible; a deleted session never launches a broken opencode. A session
 * opencode moved into a worktree is still eligible when it carries the same
 * project id as the tab.
 */
export function resolveRestoreSession(
  tab: Pick<Tab, "agentKind" | "agentSession" | "agentSessionDir" | "agentTitle" | "title" | "cwd">,
  sessions: AgentSessionInfo[],
): string | null {
  const kind = agentKindOf(tab);
  // Codex/Claude ids never go through opencode's list. A title-only tab
  // predates session ids and is still opencode.
  if (kind === "codex" || kind === "claude") return null;
  if (kind === null && !tab.agentTitle) return null;
  if (!tab.agentSession && !tab.agentTitle) return null;
  const projectId = projectIdForTab(sessions, tab.cwd);
  const byDir = (id: string) => sessions.find(
    (s) =>
      s.id === id &&
      (sessionBelongsToTab(s, tab.cwd, projectId) ||
        (!s.directory && dirsCompatible(tab.agentSessionDir, tab.cwd))),
  );

  if (validSessionId(tab.agentSession)) {
    const known = byDir(tab.agentSession);
    if (known) return known.id;
    // The list is authoritative. A stored id that is not in it was deleted
    // (or belongs to another project); fall through to the title match.
  }

  const label = tab.agentTitle || (isOpencodeTitle(tab.title) ? tab.title : "");
  const byTitle = label ? pickSessionByTitle(sessions, label, tab.cwd, projectId) : null;
  return validSessionId(byTitle) ? byTitle : null;
}

export interface RestoreEntry {
  wsIndex: number;
  tabIndex: number;
  tabId: string;
}

/** True when a tab has anything worth resolving on restore. */
export function isRestorableAgent(tab: Tab): boolean {
  return Boolean(tab.agentSession) || Boolean(tab.agentTitle) || agentKindOf(tab) !== null;
}

/**
 * Restore order: the visible tab first, then the rest of the current
 * workspace, then every other workspace. Plain shell tabs are never queued.
 */
export function restoreQueue(
  workspaces: ReadonlyArray<{ tabs: readonly Tab[]; active: number }>,
  current: number,
): RestoreEntry[] {
  const out: RestoreEntry[] = [];
  const seen = new Set<string>();
  const push = (wsIndex: number, tabIndex: number): void => {
    const tab = workspaces[wsIndex]?.tabs[tabIndex];
    if (!tab || seen.has(tab.id) || !isRestorableAgent(tab)) return;
    seen.add(tab.id);
    out.push({ wsIndex, tabIndex, tabId: tab.id });
  };
  const ws = workspaces[current];
  if (ws) {
    // The tab the user was looking at before quitting comes up first.
    push(current, ws.active);
    for (let i = 0; i < ws.tabs.length; i++) push(current, i);
  }
  for (let w = 0; w < workspaces.length; w++) {
    if (w === current) continue;
    for (let i = 0; i < workspaces[w].tabs.length; i++) push(w, i);
  }
  return out;
}
