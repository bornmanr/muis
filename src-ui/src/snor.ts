/**
 * Snor UI helpers. Pure so they unit test without a DOM or engine.
 *
 * The panel owns the conversation; these helpers decide what terminal
 * context is attached to a prompt and how the model file is labelled.
 * Nothing here touches the network or the filesystem.
 */

/** One conversation turn. `context` is the attached terminal context. */
export interface SnorTurn {
  role: "user" | "assistant";
  text: string;
  /** Never written to disk; re-attached explicitly on the next prompt. */
  context?: string;
  /** Where the attached context came from, for the transcript note. */
  source?: string;
  /**
   * Window action the model proposed. Rendered as an approval card and never
   * serialized: a pending approval must not survive a restart.
   */
  action?: SnorAction;
  /** Set once the user ran or dismissed the action. */
  actionState?: "ran" | "cancelled" | "failed";
  /** Result or refusal shown under the card. */
  actionNote?: string;
}

export interface SnorHistory {
  conversations: Record<string, SnorTurn[]>;
}

export const SNOR_HISTORY_VERSION = 1;
export const SNOR_MAX_SAVED_TURNS = 60;
export const SNOR_MAX_SAVED_TEXT = 20000;

/**
 * Parse the on-disk conversation file. Junk fields are dropped, not
 * fatal: a corrupt file starts with empty conversations. Attached
 * context is deliberately not restored.
 */
export function parseSnorHistory(json: string): SnorHistory {
  if (!json.trim()) return { conversations: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { conversations: {} };
  }
  if (typeof raw !== "object" || raw === null) return { conversations: {} };
  const source = (raw as { conversations?: unknown }).conversations;
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    return { conversations: {} };
  }
  const conversations: Record<string, SnorTurn[]> = {};
  for (const [id, value] of Object.entries(source as Record<string, unknown>)) {
    if (!id || !Array.isArray(value)) continue;
    const turns: SnorTurn[] = [];
    for (const item of value) {
      if (typeof item !== "object" || item === null) continue;
      const r = item as Record<string, unknown>;
      if (r.role !== "user" && r.role !== "assistant") continue;
      if (typeof r.text !== "string") continue;
      const text = r.text.slice(0, SNOR_MAX_SAVED_TEXT);
      if (r.role === "assistant" && !text.trim()) continue;
      turns.push({ role: r.role, text });
    }
    if (turns.length > 0) conversations[id] = turns.slice(-SNOR_MAX_SAVED_TURNS);
  }
  return { conversations };
}

/**
 * Serialize conversations for disk. The attached terminal context is
 * dropped so scrollback (which routinely contains secrets) never lands
 * in the state file; empty assistant placeholders are dropped too.
 */
export function serializeSnorHistory(
  conversations: Iterable<[string, SnorTurn[]]>,
): string {
  const out: Record<string, { role: string; text: string }[]> = {};
  for (const [id, turns] of conversations) {
    const saved = turns
      .filter((turn) => turn.text.trim() || turn.role === "user")
      .map((turn) => ({
        role: turn.role,
        text: turn.text.slice(0, SNOR_MAX_SAVED_TEXT),
      }))
      .slice(-SNOR_MAX_SAVED_TURNS);
    if (saved.length > 0) out[id] = saved;
  }
  return JSON.stringify({ version: SNOR_HISTORY_VERSION, conversations: out });
}

export interface SnorContextInput {
  tabTitle?: string;
  cwd?: string;
  /** Scrollback lines, oldest first. */
  scrollback?: string[];
  /** How many trailing scrollback lines to attach; 0 disables them. */
  maxLines: number;
  /** Mask likely secrets before the text is shown or sent. */
  scrub?: boolean;
}

export interface SnorContext {
  /** Human-readable chips describing what is attached. */
  chips: string[];
  /** Text block appended to the prompt; empty when nothing is attached. */
  text: string;
}

/** Hard cap so a pathological buffer cannot blow the context window. */
export const SNOR_MAX_CONTEXT_CHARS = 8000;

/** Trailing `max` lines, joined, trimmed to the character cap. */
export function tailLines(lines: string[], max: number): string[] {
  if (max <= 0 || lines.length === 0) return [];
  return lines.slice(-max);
}

export function buildSnorContext(input: SnorContextInput): SnorContext {
  const chips: string[] = [];
  const parts: string[] = [];
  if (input.tabTitle?.trim()) {
    chips.push(`tab: ${input.tabTitle.trim()}`);
    parts.push(`tab: ${input.tabTitle.trim()}`);
  }
  if (input.cwd?.trim()) {
    chips.push(`cwd: ${input.cwd.trim()}`);
    parts.push(`cwd: ${input.cwd.trim()}`);
  }
  const tail = tailLines(input.scrollback ?? [], input.maxLines);
  if (tail.length > 0) {
    chips.push(`${tail.length} scrollback lines`);
    parts.push("recent terminal output:\n" + tail.join("\n"));
  }
  if (parts.length === 0) return { chips, text: "" };
  let text = "Terminal context:\n" + parts.join("\n");
  if (input.scrub) text = scrubSecrets(text);
  if (text.length > SNOR_MAX_CONTEXT_CHARS) {
    text = text.slice(text.length - SNOR_MAX_CONTEXT_CHARS);
  }
  return { chips, text };
}

/** One tab as offered to the sessions card. */
export interface SnorSessionTabInfo {
  /** Stable tab id the model uses in an action block. */
  id?: string;
  title?: string;
  cwd?: string;
  /** Agent state from the tracker; unknown states are passed through. */
  state?: string | null;
  active?: boolean;
}

/** One muis session (workspace) as offered to the sessions card. */
export interface SnorSessionInfo {
  name: string;
  dir?: string;
  tabs: SnorSessionTabInfo[];
  /** Marks the session the window is looking at. */
  active?: boolean;
}

export interface SnorSessionsInput {
  sessions: SnorSessionInfo[];
  /** Session rows to include; the rest are summarised. */
  maxSessions?: number;
  maxTabsPerSession?: number;
}

export interface SnorSessionsCard {
  chips: string[];
  /** Text block for the prompt; always describes the sessions. */
  text: string;
}

const SESSIONS_MAX_SESSIONS = 8;
const SESSIONS_MAX_TABS = 5;
const SESSION_NAME_CHARS = 48;
const SESSION_VERB_CHARS = 60;

function compact(value: string | undefined, max: number): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The manager card: every session, its tabs, where they are and what the
 * agents are doing. Built from the store, never from the filesystem, so it
 * is cheap enough to attach to every prompt.
 */
export function buildSessionsCard(input: SnorSessionsInput): SnorSessionsCard {
  const sessions = input.sessions ?? [];
  const maxSessions = input.maxSessions ?? SESSIONS_MAX_SESSIONS;
  const maxTabs = input.maxTabsPerSession ?? SESSIONS_MAX_TABS;
  const tabCount = sessions.reduce((sum, session) => sum + session.tabs.length, 0);
  const chips = [
    `${sessions.length} session${sessions.length === 1 ? "" : "s"}`,
    `${tabCount} tab${tabCount === 1 ? "" : "s"}`,
  ];
  if (sessions.length === 0) {
    return { chips, text: "muis sessions: none." };
  }

  const lines: string[] = [
    `muis sessions (${sessions.length}), ${tabCount} tab${tabCount === 1 ? "" : "s"} total:`,
  ];
  for (const session of sessions.slice(0, maxSessions)) {
    const tabs = session.tabs;
    const count = `${tabs.length} tab${tabs.length === 1 ? "" : "s"}`;
    const marker = session.active ? ", current" : "";
    const dir = compact(session.dir, SESSION_VERB_CHARS);
    lines.push(
      `- ${compact(session.name, SESSION_NAME_CHARS) || "(unnamed)"} (${count}${marker})` +
        (dir ? ` — ${dir}` : ""),
    );
    if (tabs.length === 0) {
      lines.push("  (no tabs)");
      continue;
    }
    for (const tab of tabs.slice(0, maxTabs)) {
      const fields = [
        `${tab.active ? "*" : "-"} ${compact(tab.id, 16) || "(no id)"} ${compact(tab.title, SESSION_VERB_CHARS) || "(untitled)"}`,
        compact(tab.cwd, SESSION_VERB_CHARS),
        compact(tab.state ?? "", SESSION_VERB_CHARS),
      ].filter(Boolean);
      lines.push(`  ${fields.join(" — ")}`);
    }
    if (tabs.length > maxTabs) {
      lines.push(`  … ${tabs.length - maxTabs} more tab${tabs.length - maxTabs === 1 ? "" : "s"}`);
    }
  }
  if (sessions.length > maxSessions) {
    lines.push(`… ${sessions.length - maxSessions} more session${sessions.length - maxSessions === 1 ? "" : "s"}`);
  }
  return { chips, text: lines.join("\n") };
}

/**
 * Mask likely secrets in terminal text. Best effort, deliberately
 * conservative: known token shapes and `key = value` credential lines,
 * plus userinfo in URLs and PEM private-key blocks. Users still see the
 * exact payload before sending.
 */
export function scrubSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted aws key]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted github token]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[redacted api key]")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]{12,}=*/gi, "$1 [redacted]")
    .replace(
      /\b((?:api[_-]?key|token|secret|password|passwd|pwd)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"']{6,})/gi,
      "$1[redacted]",
    )
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+):[^\s/@]+@/gi, "$1:[redacted]@");
}

/**
 * A window action Snor may propose. The panel renders an approval card and
 * the user runs it; nothing here executes on its own.
 */
export type SnorAction =
  | { do: "tab"; session: string; cwd?: string }
  | { do: "focus"; tab: string }
  | { do: "send"; tab: string; text: string };

export interface SnorParsedReply {
  /** The reply with the action block removed. */
  text: string;
  action: SnorAction | null;
  /** Set when a block looked like an action but was rejected. */
  error?: string;
}

/** Longest line Snor may type into a tab. */
export const SNOR_MAX_ACTION_TEXT = 2000;

const ACTION_FENCE = /```(?:json)?[ \t]*\r?\n([\s\S]*?)```/g;

/**
 * Pull the first fenced JSON block that carries a `do` key out of a reply.
 * Other code blocks — command examples, diffs — are left alone, and a block
 * that parses but fails validation is reported instead of run.
 */
export function parseSnorAction(reply: string): SnorParsedReply {
  const source = reply ?? "";
  ACTION_FENCE.lastIndex = 0;
  for (let match = ACTION_FENCE.exec(source); match; match = ACTION_FENCE.exec(source)) {
    let raw: unknown;
    try {
      raw = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    if (!("do" in (raw as Record<string, unknown>))) continue;
    const text = stripActionBlock(source, match[0]);
    const parsed = validateAction(raw as Record<string, unknown>);
    return parsed.ok ? { text, action: parsed.action } : { text, action: null, error: parsed.error };
  }
  return { text: source, action: null };
}

function stripActionBlock(source: string, block: string): string {
  const at = source.indexOf(block);
  const without = at < 0 ? source : source.slice(0, at) + source.slice(at + block.length);
  return without.replace(/\n{3,}/g, "\n\n").trim();
}

/** Field text: trimmed, non-empty, capped, no NUL. */
type Field = { ok: true; value: string } | { ok: false; error: string };

function field(value: unknown, max: number, name: string): Field {
  if (value === undefined || value === null) return { ok: false, error: `${name} is required` };
  if (typeof value !== "string") return { ok: false, error: `${name} must be a string` };
  const text = value.trim();
  if (!text) return { ok: false, error: `${name} is required` };
  if (text.includes("\u0000")) return { ok: false, error: `${name} contains a NUL byte` };
  if (text.length > max) return { ok: false, error: `${name} is longer than ${max} characters` };
  return { ok: true, value: text };
}

type Validated = { ok: true; action: SnorAction } | { ok: false; error: string };

function validateAction(raw: Record<string, unknown>): Validated {
  const verb = raw.do;
  if (verb === "tab") {
    const session = field(raw.session, 64, "session");
    if (!session.ok) return session;
    if (raw.cwd === undefined || raw.cwd === null || raw.cwd === "") {
      return { ok: true, action: { do: "tab", session: session.value } };
    }
    const cwd = field(raw.cwd, 512, "cwd");
    if (!cwd.ok) return cwd;
    return { ok: true, action: { do: "tab", session: session.value, cwd: cwd.value } };
  }
  if (verb === "focus") {
    const tab = field(raw.tab, 64, "tab");
    if (!tab.ok) return tab;
    return { ok: true, action: { do: "focus", tab: tab.value } };
  }
  if (verb === "send") {
    const tab = field(raw.tab, 64, "tab");
    if (!tab.ok) return tab;
    const text = field(raw.text, SNOR_MAX_ACTION_TEXT, "text");
    if (!text.ok) return text;
    return { ok: true, action: { do: "send", tab: tab.value, text: text.value } };
  }
  return { ok: false, error: `unknown action: ${String(verb)}` };
}

/** One-line summary of an action for the approval card. */
export function describeSnorAction(action: SnorAction): string {
  if (action.do === "tab") {
    return `open a tab in session ${action.session}${action.cwd ? ` at ${action.cwd}` : ""}`;
  }
  if (action.do === "focus") return `focus tab ${action.tab}`;
  return `send a line to tab ${action.tab}`;
}

/** Compose the user message: their prompt plus the attached context. */
export function snorPrompt(text: string, context: string): string {
  const prompt = text.trim();
  if (!context) return prompt;
  return `${prompt}\n\n${context}`;
}

/** One message as llama-server's chat endpoint receives it. */
export interface SnorChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** Hard cap for the context attached to a single prompt. */
export const SNOR_MAX_ATTACHED_CHARS = 12000;

/** Rough chars-per-token for the English and code Snor sees. */
export const SNOR_CHARS_PER_TOKEN = 4;

/** Room requested in `max_tokens`; kept in sync with the shell. */
export const SNOR_ANSWER_TOKENS = 1024;

/** Prompt tokens kept free for the chat template and tokenizer drift. */
export const SNOR_BUDGET_MARGIN = 256;

export function estimateSnorTokens(text: string): number {
  return Math.ceil(text.length / SNOR_CHARS_PER_TOKEN);
}

export interface SnorRequestPlan {
  messages: SnorChatMessage[];
  /** Oldest turns left out so the prompt fits the context window. */
  dropped: number;
  /** Characters of attached context cut to fit. */
  clipped: number;
  /** Estimated tokens of the request, system prompt included. */
  tokens: number;
}

/**
 * Build the exact message list for one turn.
 *
 * The request has to fit the engine's context window: llama-server
 * answers 400 once the prompt is over it, and because the conversation
 * only grows that failure never clears on its own. Only the newest user
 * turn keeps its attached context — re-sending the context of every
 * earlier turn is what blew the window in the first place. If the
 * history still does not fit, the oldest turns are dropped, then the
 * attached context is clipped. The newest turn is always kept.
 */
export function planSnorRequest(input: {
  turns: SnorTurn[];
  system?: string;
  /** llama-server context size in tokens; 0 or missing disables the check. */
  ctxSize?: number;
  answerTokens?: number;
}): SnorRequestPlan {
  const turns = input.turns.filter(
    (turn) => turn.role === "user" || turn.text.trim().length > 0,
  );
  const system = input.system?.trim() ?? "";
  const ctxSize = input.ctxSize ?? 0;
  const answerTokens = Math.min(input.answerTokens ?? SNOR_ANSWER_TOKENS, Math.floor(ctxSize / 2));
  const budget =
    ctxSize > 0
      ? Math.max(
          Math.floor(ctxSize / 4),
          ctxSize - answerTokens - SNOR_BUDGET_MARGIN - estimateSnorTokens(system),
        )
      : Number.POSITIVE_INFINITY;

  let lastUser = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "user") {
      lastUser = i;
      break;
    }
  }

  const newest: SnorChatMessage[] = [];
  let clipped = 0;
  let dropped = 0;
  let used = 0;

  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const isNewestUser = i === lastUser;
    let context = isNewestUser ? (turn.context ?? "") : "";
    if (context.length > SNOR_MAX_ATTACHED_CHARS) {
      clipped += context.length - SNOR_MAX_ATTACHED_CHARS;
      context = context.slice(-SNOR_MAX_ATTACHED_CHARS);
    }
    let content = turn.role === "user" ? snorPrompt(turn.text, context) : turn.text;

    if (!isNewestUser && estimateSnorTokens(content) > budget - used) {
      dropped = i + 1;
      break;
    }

    // The newest turn is always sent; if it alone is too big, keep the
    // tails of its context and text instead of failing the request.
    const room = Math.max(0, Math.floor((budget - used) * SNOR_CHARS_PER_TOKEN));
    if (content.length > room) {
      if (context) {
        const keep = Math.max(0, room - snorPrompt(turn.text, "").length - 2);
        if (keep < context.length) {
          clipped += context.length - keep;
          context = context.slice(-keep);
          content = snorPrompt(turn.text, context);
        }
      }
      if (content.length > room) content = room > 0 ? content.slice(-room) : "";
    }

    used += estimateSnorTokens(content);
    newest.push({ role: turn.role, content });
  }

  return {
    messages: newest.reverse(),
    dropped,
    clipped,
    tokens: used + estimateSnorTokens(system),
  };
}

export type SnorSlash =
  | { command: "git"; arg: string }
  | { command: "docs"; arg: string }
  | { command: "file"; arg: string }
  | { command: "todos"; arg: string }
  | { command: "sessions"; arg: string };

/** Recognize the read-only slash commands; anything else is a prompt. */
export function parseSnorSlash(text: string): SnorSlash | null {
  const m = /^\/(git|docs|file|todos|sessions)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  return {
    command: m[1].toLowerCase() as SnorSlash["command"],
    arg: (m[2] ?? "").trim(),
  };
}

/** File name of the configured GGUF, for the panel header. */
export function snorModelName(path: string | null | undefined): string {
  const value = path?.trim();
  if (!value) return "not configured";
  const parts = value.split(/[\\/]/);
  return parts[parts.length - 1] || value;
}

const STATE_LABELS: Record<string, string> = {
  stopped: "stopped",
  starting: "starting…",
  ready: "ready",
  streaming: "answering…",
  error: "error",
};

export function snorStateLabel(state: string | undefined): string {
  if (!state) return STATE_LABELS.stopped;
  return STATE_LABELS[state] ?? state;
}

/** Compact byte size for the model catalog. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit >= 1 ? 2 : 0)} ${units[unit]}`;
}
