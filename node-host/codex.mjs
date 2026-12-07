/**
 * Codex config editing for the opt-in standalone mode.
 *
 * Codex 0.157+ routes the TUI through a shared `app-server` daemon, so
 * lifecycle hooks inherit the environment (`MUIS_TAB_ID`, tmux's `TMUX_PANE`)
 * of whichever client started that daemon. Disabling `daemon_auto_start` in
 * Codex's own config keeps every launch in its own process, which is what
 * covers codex the user starts, not only the resume lines muis types.
 *
 * muis only manages the key it wrote (marked with a comment), so toggling the
 * setting off never removes a user's own entry.
 */
import fs from "node:fs/promises";
import path from "node:path";

export const STANDALONE_MARKER = "# muis: standalone Codex mode";
const STANDALONE_KEY = "daemon_auto_start";
const STANDALONE_DOTTED = `features.${STANDALONE_KEY}`;

/** A TOML table header's name, without brackets. */
function headerOf(line) {
  const text = line.trim();
  if (text.startsWith("[") && text.endsWith("]")) return text.slice(1, -1).trim();
  return null;
}

/** A `key = value` pair, ignoring comments and blank lines. */
function keyValue(line) {
  const text = line.trim();
  if (!text || text.startsWith("#")) return null;
  const at = text.indexOf("=");
  if (at < 0) return null;
  return [text.slice(0, at).trim(), text.slice(at + 1).trim()];
}

/** The value without an inline comment or surrounding quotes. */
function bareValue(value) {
  return value.split("#")[0].trim().replace(/^(["'])|(["'])$/g, "");
}

function rebuild(lines, crlf) {
  const eol = crlf ? "\r\n" : "\n";
  return `${lines.join(eol)}${eol}`;
}

/**
 * Apply or remove muis's standalone-Codex key in `text`.
 *
 * Returns `{ text, edit }` where `edit` is `changed`, `already-on`,
 * `already-off`, or `conflict`. An explicit `daemon_auto_start = true` is
 * reported as a conflict instead of being overwritten silently.
 */
export function editStandalone(text, enabled) {
  const crlf = text.includes("\r\n");
  const normalized = crlf ? text.replace(/\r\n/g, "\n") : text;
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return enabled ? editOn(lines, text, crlf) : editOff(lines, text, crlf);
}

function editOn(lines, original, crlf) {
  let section = null;
  let featuresAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const header = headerOf(lines[i]);
    if (header !== null) {
      section = header;
      if (header === "features") featuresAt = i;
      continue;
    }
    const pair = keyValue(lines[i]);
    if (!pair) continue;
    const [key, value] = pair;
    const inFeatures = section === "features";
    const dotted = section === null && key === STANDALONE_DOTTED;
    if ((inFeatures && key === STANDALONE_KEY) || dotted) {
      return bareValue(value) === "false"
        ? { text: original, edit: "already-on" }
        : { text: original, edit: "conflict" };
    }
  }
  const out = [...lines];
  if (featuresAt >= 0) {
    out.splice(featuresAt + 1, 0, STANDALONE_MARKER, `${STANDALONE_KEY} = false`);
  } else {
    if (out.length && out[out.length - 1].trim() !== "") out.push("");
    out.push("[features]", STANDALONE_MARKER, `${STANDALONE_KEY} = false`);
  }
  return { text: rebuild(out, crlf), edit: "changed" };
}

function editOff(lines, original, crlf) {
  const out = [];
  let removed = false;
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === STANDALONE_MARKER) {
      const next = lines[i + 1] ? keyValue(lines[i + 1]) : null;
      const keyFollows = next && next[0] === STANDALONE_KEY && bareValue(next[1]) === "false";
      i += keyFollows ? 2 : 1;
      removed = true;
      continue;
    }
    out.push(lines[i]);
    i++;
  }
  return removed
    ? { text: rebuild(out, crlf), edit: "changed" }
    : { text: original, edit: "already-off" };
}

/** Read, edit, and atomically write `<codexHome>/config.toml`. */
export async function setStandalone(codexHome, enabled) {
  const file = path.join(codexHome, "config.toml");
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const { text: next, edit } = editStandalone(text, enabled);
  if (edit !== "changed") return { path: file, edit };
  await fs.mkdir(codexHome, { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, next, "utf8");
  await fs.rename(temp, file);
  return { path: file, edit };
}

async function writeConfig(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, text, "utf8");
  await fs.rename(temp, file);
}

export const NOTIFY_MARKER = "# muis: codex notify hook";

/**
 * Apply or update muis's global `notify` entry in `text`.
 *
 * `notify` must sit at the root of `config.toml`; a bare key after a table
 * header belongs to that table and never fires. The entry is inserted before
 * the first header. A marked line is ours and is updated in place; any other
 * notifier is reported as a conflict and left alone.
 */
export function editNotify(text, argv) {
  const crlf = text.includes("\r\n");
  const normalized = crlf ? text.replace(/\r\n/g, "\n") : text;
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const desired = `notify = ${JSON.stringify(argv)}`;
  let section = null;
  let firstTable = -1;
  for (let i = 0; i < lines.length; i++) {
    const header = headerOf(lines[i]);
    if (header !== null) {
      if (firstTable < 0) firstTable = i;
      section = header;
      continue;
    }
    if (lines[i].trim() === NOTIFY_MARKER) {
      const next = lines[i + 1] ? keyValue(lines[i + 1]) : null;
      const owned = next && next[0] === "notify" && section === null;
      if (!owned) return { text, edit: "conflict" };
      if (lines[i + 1].trim() === desired) return { text, edit: "already" };
      lines[i + 1] = desired;
      return { text: rebuild(lines, crlf), edit: "changed" };
    }
    if (section === null) {
      const pair = keyValue(lines[i]);
      if (pair && pair[0] === "notify") {
        return lines[i].trim() === desired
          ? { text, edit: "already" }
          : { text, edit: "conflict" };
      }
    }
  }
  let at = firstTable < 0 ? lines.length : firstTable;
  if (firstTable < 0 && lines.length && lines[lines.length - 1].trim() !== "") {
    lines.push("");
    at = lines.length;
  }
  lines.splice(at, 0, NOTIFY_MARKER, desired);
  if (firstTable >= 0 && lines[at + 2].trim() !== "") lines.splice(at + 2, 0, "");
  return { text: rebuild(lines, crlf), edit: "changed" };
}

/**
 * One idempotent Codex setup pass: the notify hook (turn completions and
 * exact thread ids) plus standalone mode (each tab's hook inherits its own
 * MUIS_TAB_ID). A foreign notify entry is never replaced.
 */
export async function ensureIntegration(codexHome, argv) {
  const file = path.join(codexHome, "config.toml");
  const exists = await fs.stat(codexHome).then((s) => s.isDirectory()).catch(() => false);
  if (!exists) {
    return { path: file, notify: argv, notifyEdit: "already", standalone: "skipped" };
  }
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const notified = editNotify(text, argv);
  const standaloneEdit = editStandalone(notified.text, true);
  if (standaloneEdit.text !== text) await writeConfig(file, standaloneEdit.text);
  return {
    path: file,
    notify: argv,
    notifyEdit: notified.edit,
    standalone: standaloneEdit.edit,
  };
}
