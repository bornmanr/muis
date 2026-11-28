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

/** Normalize a path for comparison: forward slashes, no trailing slash. */
export function normalizeDir(p: string | null | undefined): string {
  if (!p) return "";
  const s = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return s || "/";
}

/** True for `C:/...` and `//server/share` paths. */
function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:\//.test(p) || p.startsWith("//");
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
 */
export function latchPatch(
  tab: Pick<Tab, "agentKind" | "agentSession" | "agentSessionDir" | "cwd">,
  id: string | null | undefined,
  dir: string | null | undefined,
  agent?: string | null,
): AgentSessionPatch | null {
  const kind = isAgentKind(agent) ? agent : inferAgentKind(id);
  if (!kind || !validSessionIdFor(kind, id)) return null;
  const directory = dir?.trim() || undefined;
  if (directory && !dirsCompatible(directory, tab.cwd)) return null;
  const sameSession = tab.agentSession === id;
  const sameKind = agentKindOf(tab) === kind;
  const sameDir = !directory || tab.agentSessionDir === directory;
  if (sameSession && sameKind && sameDir) return null;
  return {
    agentKind: kind,
    agentSession: id,
    ...(directory ? { agentSessionDir: directory } : {}),
  };
}

/** argv0 wrappers that do not change which program actually runs. */
const WRAPPERS = new Set(["sudo", "command", "exec", "env", "nice", "time", "doas"]);

/** Program basename without a Windows executable suffix. */
function programName(cmd: string): string {
  return (cmd.split(/[\\/]/).pop() ?? "").replace(/\.(exe|cmd|bat)$/i, "");
}

/**
 * True when a shell command line launches opencode (possibly through a
 * wrapper or leading assignments). Only argv0 is considered, so
 * `cat opencode.log` does not match.
 */
export function isOpencodeCommand(cmd: string | null | undefined): boolean {
  return agentCommandKind(cmd) === "opencode";
}

/** The agent a command line launches, from argv0 only. */
export function agentCommandKind(cmd: string | null | undefined): AgentKind | null {
  if (!cmd) return null;
  const tokens = cmd.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || WRAPPERS.has(t) || t.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  const prog = programName(tokens[i] ?? "");
  if (prog === "opencode") return "opencode";
  if (prog === "codex") return "codex";
  if (prog === "claude") return "claude";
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
  const patch = latchPatch(tab, session, dir, agent);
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
  return `codex resume ${id}`;
}

/** The fallback when the tab has no latched id yet. */
export function codexResumeLast(): string {
  return "codex resume --last";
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
 * Best codex session for a restored tab: the newest session in the tab's
 * directory that no other tab has claimed. Same-directory sibling tabs get
 * different sessions instead of all resuming the newest one.
 */
export function pickCodexSession(
  sessions: AgentSessionInfo[],
  cwd: string,
  claimed: ReadonlySet<string> = new Set(),
): string | null {
  for (const s of sessions) {
    if (dirsCompatible(s.directory, cwd) && !claimed.has(s.id) && isUuidSessionId(s.id)) {
      return s.id;
    }
  }
  return null;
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
