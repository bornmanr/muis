/**
 * Minimal OSC sequence observer. Watches pty output for:
 *   OSC 7 ; file://host/path BEL    -> current working directory
 *   OSC 0/2 ; title BEL|ST           -> window/tab title
 *   OSC 9 ; message BEL              -> desktop notification (iTerm2)
 *   OSC 777 ; notify ; title ; body  -> desktop notification (rxvt)
 *   OSC 7501 ; state=... : app=...   -> agent lifecycle (Codex terminal integration)
 *   OSC 99 ; meta ; payload ST       -> desktop notification (kitty)
 * Everything else passes through untouched (xterm still gets the full
 * byte stream). Sequences split across output chunks are reassembled.
 *
 * Fish on Veldmuis already emits cwd/title, so this works with zero shell
 * config. Other shells need an OSC 7 prompt hook (see README).
 */

export type NotifySource = "osc9" | "osc777" | "osc99" | "cli" | "command";

export type NotifyEvent = {
  type: "notify";
  title: string | null;
  body: string;
  source: NotifySource;
  /** OSC 99 urgency: 0 low, 1 normal, 2 critical. */
  urgency?: number;
};

export type OscEvent =
  | { type: "cwd"; path: string }
  | { type: "title"; title: string }
  | { type: "cmd-start"; cmd?: string }
  | { type: "cmd-end"; exit: number | null }
  /** OSC 9;4 progress: 0 clear, 1 normal, 2 error, 3 indeterminate, 4 paused. */
  | { type: "progress"; state: number; percent: number | null }
  /** OSC 777 fallback for an agent too simple to run `muis-agent report`. */
  | { type: "agent-state"; state: string; app?: string }
  /** OSC 7501;state=clear: the agent's session is gone. */
  | { type: "agent-clear" }
  | NotifyEvent;

/** In-flight OSC 99 fragments, keyed by notification id. */
interface PendingNotify {
  title: string;
  body: string;
  urgency?: number;
}

/** Cap reassembled OSC 99 text to avoid unbounded growth from a stuck app. */
const MAX_NOTIFY_CHARS = 8192;

const ESC = 0x1b;
const BEL = 0x07;
const utf8 = new TextDecoder();

export class OscParser {
  private pending: number[] = [];
  private notifChunks = new Map<string, PendingNotify>();

  /** Feed raw pty bytes; returns any completed OSC events. */
  push(bytes: Uint8Array): OscEvent[] {
    const events: OscEvent[] = [];
    // Prepend any incomplete tail from the previous chunk.
    const buf = this.pending.length > 0
      ? [...this.pending, ...bytes]
      : [...bytes];
    this.pending = [];
    let i = 0;
    while (i < buf.length) {
      if (buf[i] === ESC && i + 1 < buf.length && buf[i + 1] === 0x5d /* ] */) {
        const end = findOscEnd(buf, i + 2);
        if (end === -1) {
          // Incomplete: hold for the next chunk (cap runaway growth).
          this.pending = buf.slice(i).slice(-4096);
          break;
        }
        const body = utf8.decode(Uint8Array.from(buf.slice(i + 2, end.termStart)));
        const ev = parseOscBody(body, this.notifChunks);
        if (ev) events.push(ev);
        i = end.next;
      } else {
        i++;
      }
    }
    return events;
  }
}

/** Locate the BEL or ST terminator from `from`. */
function findOscEnd(buf: number[], from: number): { termStart: number; next: number } | -1 {
  for (let i = from; i < buf.length; i++) {
    if (buf[i] === BEL) return { termStart: i, next: i + 1 };
    if (buf[i] === ESC) {
      if (i + 1 >= buf.length) return -1; // split ST, wait for more
      if (buf[i + 1] === 0x5c /* \ */) return { termStart: i, next: i + 2 };
      // Lone ESC inside OSC: malformed, skip the sequence start.
      return { termStart: i, next: i + 1 };
    }
  }
  return -1;
}

function parseOscBody(
  body: string,
  notifChunks?: Map<string, PendingNotify>,
): OscEvent | null {
  const semi = body.indexOf(";");
  if (semi < 0) return null;
  const ps = body.slice(0, semi);
  const pt = body.slice(semi + 1);
  if (ps === "7") {
    const path = fileUrlPath(pt);
    return path ? { type: "cwd", path } : null;
  }
  if (ps === "0" || ps === "2") {
    return { type: "title", title: pt };
  }
  if (ps === "9") {
    // OSC 9 ; message BEL. ConEmu overloads OSC 9 with numeric subcommands
    // (9;4 progress, 9;9 cwd); a leading all-digit field is not a message.
    const first = pt.split(";", 1)[0];
    if (first === "9") {
      // OSC 9 ; 9 ; C:\path — ConEmu's cwd report, used by clink.
      const parts = pt.split(";");
      const path = decodePath(parts.slice(2).join(";"));
      return path ? { type: "cwd", path } : null;
    }
    if (first === "4") {
      // OSC 9 ; 4 ; state ; percent — the same channel Windows Terminal,
      // WezTerm and kitty use, so tools already emit it.
      const parts = pt.split(";");
      const state = parseInt(parts[1] ?? "", 10);
      if (Number.isNaN(state) || state < 0 || state > 4) return null;
      const rawPercent = parseInt(parts[2] ?? "", 10);
      const percent = Number.isNaN(rawPercent)
        ? null
        : Math.max(0, Math.min(100, rawPercent));
      return { type: "progress", state, percent };
    }
    if (first.length > 0 && /^\d+$/.test(first)) return null;
    const body = pt.trim();
    if (!body) return null;
    return { type: "notify", title: null, body, source: "osc9" };
  }
  if (ps === "777") {
    // OSC 777 ; notify ; title ; body BEL. Only the notify subtype is a
    // notification; other subtypes (e.g. container metadata) are ignored.
    const parts = pt.split(";");
    if (parts[0] === "muis-state") {
      // OSC 777 ; muis-state ; working|blocked|done|idle
      const state = (parts[1] ?? "").trim();
      const known = ["working", "blocked", "done", "idle"];
      return known.includes(state) ? { type: "agent-state", state } : null;
    }
    if (parts[0] !== "notify") return null;
    const title = (parts[1] ?? "").trim();
    const body = parts.slice(2).join(";").trim();
    if (!body && !title) return null;
    return { type: "notify", title: title || null, body, source: "osc777" };
  }
  if (ps === "7501") {
    // Codex's terminal integration: `state=working:app=codex`, with extra
    // fields such as `kind=permission` on a blocked state. Trust-free and on
    // by default, so the tab state matches Codex without any hook install.
    const fields = new Map<string, string>();
    for (const part of pt.split(":")) {
      const at = part.indexOf("=");
      if (at > 0) fields.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
    }
    const raw = (fields.get("state") ?? "").toLowerCase();
    if (!raw) return null;
    if (raw === "clear") return { type: "agent-clear" };
    // `waiting` is what Codex reports while an approval prompt is open.
    const state =
      raw === "waiting" ? "blocked" : raw === "blocked" ? "blocked" : raw;
    const known = ["working", "blocked", "done", "idle"];
    if (!known.includes(state)) return null;
    const app = fields.get("app") || undefined;
    return { type: "agent-state", state, ...(app ? { app } : {}) };
  }
  if (ps === "99") {
    return parseOsc99(pt, notifChunks);
  }
  if (ps === "133") {
    // Semantic prompt markers (FinalTerm / OSC 133):
    //   A = prompt start, B = command start, C = command executed,
    //   D[;exit] = command finished. Only C/D drive the command bar.
    const kind = pt[0]?.toUpperCase();
    if (kind === "C") {
      // fish (and others) may append the command line, e.g.
      // `133;C;cmdline_url=echo%20hi`. Prefer it over keystroke capture.
      const params = pt.slice(1).replace(/^;/, "");
      const m = /(?:^|;)cmdline_url=([^;]*)/.exec(params);
      if (m) {
        let cmd = m[1];
        try {
          cmd = decodeURIComponent(cmd);
        } catch {
          /* keep raw */
        }
        return { type: "cmd-start", cmd };
      }
      return { type: "cmd-start" };
    }
    if (kind === "D") {
      const code = pt.slice(1).replace(/^;/, "").split(";")[0];
      const n = parseInt(code, 10);
      return { type: "cmd-end", exit: Number.isNaN(n) ? null : n };
    }
  }
  return null;
}

/** Percent-decode a path without ever throwing on malformed input. */
export function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Whether this page is running on Windows (the only place UNC matters). */
function runningOnWindows(): boolean {
  try {
    return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
  } catch {
    return false;
  }
}

/**
 * Turn an OSC 7 `file://` URL into a usable path.
 *
 * Windows shells emit both `file:///C:/dir` and `file://C:/dir`; the leading
 * slash before a drive letter must go, or spawning there fails. On Windows a
 * host part (`file://server/share`) is a UNC path and keeps the host;
 * `localhost` is the local machine, not a share. On POSIX the host is the
 * reporting machine's name and is dropped, as terminals always did.
 */
export function fileUrlPath(raw: string, windows = runningOnWindows()): string | null {
  const pt = raw.trim();
  // `file://C:/dir` (drive in the authority position).
  const drive = /^file:\/\/([A-Za-z]:)(\/.*)?$/.exec(pt);
  if (drive) return decodePath(`${drive[1]}${drive[2] ?? "/"}`);
  const m = /^file:\/\/([^/]*)(\/.*)?$/.exec(pt);
  if (!m) return null;
  const host = m[1] ?? "";
  let path = decodePath(m[2] ?? "/");
  if (/^\/[A-Za-z]:(\/|$)/.test(path)) path = path.slice(1);
  if (windows && host && host.toLowerCase() !== "localhost") {
    const share = path.replace(/\//g, "\\");
    return `\\\\${host}${share}`;
  }
  return path;
}

/**
 * OSC 99 (kitty) notification: `metadata ; payload`, where metadata is
 * colon-separated `key=value` pairs. Title/body fragments with the same
 * id accumulate until a fragment without `d=0` (done) arrives.
 */
function parseOsc99(
  pt: string,
  chunks?: Map<string, PendingNotify>,
): NotifyEvent | null {
  if (!chunks) return null;
  const semi = pt.indexOf(";");
  if (semi < 0) return null;
  const meta = parseNotifyMeta(pt.slice(0, semi));
  const payload = pt.slice(semi + 1);

  const kind = meta.p ?? "title";
  if (kind !== "title" && kind !== "body") return null; // close/icon/query...
  const text = decodeNotifyPayload(payload, meta.e === "1");
  if (text === null) return null;

  const id = meta.i ?? "";
  const cur = chunks.get(id) ?? { title: "", body: "" };
  if (kind === "title") cur.title += text;
  else cur.body += text;
  if (meta.u !== undefined) {
    const u = parseInt(meta.u, 10);
    if (!Number.isNaN(u)) cur.urgency = u;
  }

  if (cur.title.length + cur.body.length > MAX_NOTIFY_CHARS) {
    chunks.delete(id);
    return null;
  }

  // `d` defaults to 1 (complete); only an explicit 0 defers.
  if ((meta.d ?? "1") === "0") {
    chunks.set(id, cur);
    return null;
  }
  chunks.delete(id);
  if (!cur.title && !cur.body) return null;

  const ev: NotifyEvent = {
    type: "notify",
    title: cur.title || null,
    body: cur.body,
    source: "osc99",
  };
  if (cur.urgency !== undefined) ev.urgency = cur.urgency;
  return ev;
}

/** Parse `k=v:k=v` notification metadata; first `=` splits, empty keys skipped. */
function parseNotifyMeta(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of s.split(":")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

/** Decode an OSC 99 payload; base64 when `e=1`, else plain UTF-8 text. */
function decodeNotifyPayload(payload: string, base64: boolean): string | null {
  if (!base64) return payload;
  try {
    const bin = atob(payload);
    return utf8.decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}
