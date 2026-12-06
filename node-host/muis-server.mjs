#!/usr/bin/env node
/**
 * muis browser host, JavaScript build.
 *
 * Same job as `crates/muis-server`: serve `src-ui/dist` on loopback and own
 * the ptys. This variant exists for machines where policy refuses to start
 * freshly compiled executables; it runs entirely inside `node.exe`, which is
 * already installed and allowed, so there is nothing to compile.
 *
 *   node muis-server.mjs [--port N] [--no-open] [--testmode] [--root DIR]
 *
 * Protocol is identical to the Rust host, so the frontend cannot tell them
 * apart: `POST /rpc/<command>` mirrors the shell command surface, and one
 * WebSocket per tab carries the same `{session_id, frame}` worker frames.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection, createServer as createPipeServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import nodePty from "node-pty";
import { WebSocketServer } from "ws";

import { openBrowser } from "./open.mjs";
import { setStandalone } from "./codex.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === "win32";
const USE = "node muis-server.mjs (no compiled binary)";

/* ------------------------------- options ------------------------------- */

/** A published package ships `dist` next to this script; a checkout does not. */
function defaultRoot() {
  const packed = path.join(HERE, "dist");
  if (existsSync(path.join(packed, "index.html"))) return packed;
  return path.resolve(HERE, "..", "src-ui", "dist");
}

function parseArgs(argv) {
  const options = {
    port: 0,
    open: true,
    app: false,
    testmode: false,
    root: defaultRoot(),
    daemon: "auto",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port") options.port = Number(argv[++i]);
    else if (arg === "--no-open") options.open = false;
    else if (arg === "--app") options.app = true;
    else if (arg === "--testmode") options.testmode = true;
    else if (arg === "--root") options.root = path.resolve(argv[++i]);
    else if (arg === "--daemon") options.daemon = path.resolve(argv[++i]);
    else if (arg === "--no-daemon") options.daemon = "off";
    else if (arg === "-h" || arg === "--help") {
      console.log(
        `${USE}\n\n` +
          "usage: node muis-server.mjs [--port N] [--no-open] [--app] [--testmode] [--root DIR]\n" +
          "                            [--daemon PATH | --no-daemon]\n\n" +
          "  --port N    listen port (default: the OS picks one)\n" +
          "  --no-open   do not launch a browser\n" +
          "  --app       open a Chromium/Edge app window instead of a tab\n" +
          "  --testmode  fresh sessions, nothing persisted, separate notify pipe\n" +
          "  --root DIR  frontend bundle directory (default: src-ui/dist)\n" +
          "  --daemon P  attach to the muis-daemon at socket P\n" +
          "  --no-daemon keep one pool per browser tab (pre-daemon behaviour)\n",
      );
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}\n\n${USE} --help`);
      process.exit(2);
    }
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    console.error("--port must be a number between 0 and 65535");
    process.exit(2);
  }
  return options;
}

/* -------------------------------- paths -------------------------------- */

function portableDir() {
  if (!IS_WIN) return null;
  // Next to this script, not next to node.exe: the host may be a shared
  // install, and "the folder I put muis in" is what a portable copy means.
  return existsSync(path.join(HERE, "muis.portable")) ? path.join(HERE, "data") : null;
}

function homeOverride() {
  if (process.env.MUIS_HOME) return process.env.MUIS_HOME;
  return portableDir();
}

function configDir() {
  const home = homeOverride();
  if (home) return path.join(home, "config");
  if (IS_WIN && process.env.APPDATA) return path.join(process.env.APPDATA, "muis");
  return path.join(os.homedir(), ".config", "muis");
}

function stateDir() {
  const home = homeOverride();
  if (home) return path.join(home, "state");
  if (IS_WIN) return configDir();
  return path.join(os.homedir(), ".local", "share", "muis");
}

function logDir() {
  if (homeOverride()) return path.join(stateDir(), "logs");
  if (IS_WIN && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, "muis", "logs");
  return path.join(stateDir(), "logs");
}

const LOG_FILE = path.join(logDir(), "muis-server.log");

/** Create the log directory once; appending to a missing directory fails. */
const logReady = fs
  .mkdir(path.dirname(LOG_FILE), { recursive: true })
  .then(() => true)
  .catch((error) => {
    console.error(`muis-server: cannot create log directory: ${error.message}`);
    return false;
  });

function log(level, message) {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}`;
  if (level === "error" || level === "warn") console.error(line);
  else if (process.env.MUIS_LOG === "debug" || level === "info") console.log(line);
  void logReady.then((ready) => {
    if (!ready) return;
    fs.appendFile(LOG_FILE, line + "\n").catch((error) => {
      // Logging must never take the host down, but silence hides real problems.
      if (process.env.MUIS_LOG === "debug") {
        console.error(`muis-server: log write failed: ${error.message}`);
      }
    });
  });
}

/* ------------------------------- helpers ------------------------------- */

function findOnPath(name) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, name);
    if (existsSync(full)) return full;
  }
  return null;
}

function defaultShell() {
  if (IS_WIN) {
    for (const name of ["pwsh.exe", "powershell.exe", "cmd.exe"]) {
      const found = findOnPath(name);
      if (found) return found;
    }
    return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  }
  const shell = process.env.SHELL;
  if (shell && shell.startsWith("/") && existsSync(shell)) return shell;
  for (const candidate of ["/usr/bin/fish", "/bin/bash", "/bin/sh"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

/**
 * Startup arguments that make PowerShell report its cwd with OSC 7.
 *
 * A Windows shell otherwise has no prompt integration, so `cd` never reaches
 * the UI and a new tab inherits a stale folder. The wrapper keeps the user's
 * own prompt function (profiles load before `-Command`) and only prepends the
 * cwd report. Set MUIS_SHELL_INTEGRATION=0 to opt out.
 */
function shellIntegrationArgs(shell) {
  if (!IS_WIN || process.env.MUIS_SHELL_INTEGRATION === "0") return [];
  const name = path.basename(shell).toLowerCase().replace(/\.exe$/, "");
  if (name !== "powershell" && name !== "pwsh") return [];
  const script = [
    "$global:__MuisPrompt = $function:prompt",
    "function global:prompt {",
    "  $p = (Get-Location).Path",
    "  $u = $p -replace '\\\\','/'",
    "  $url = if ($u.StartsWith('//')) { 'file:' + $u } else { 'file:///' + $u }",
    "  [Console]::Write(([string][char]27) + ']7;' + $url + ([string][char]7))",
    "  if ($global:__MuisPrompt) { & $global:__MuisPrompt } else { \"PS $p> \" }",
    "}",
  ].join("\n");
  return ["-NoLogo", "-NoExit", "-Command", script];
}

/** Run a console tool; npm-installed `.cmd` shims need a shell on Windows. */
function runTool(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      shell: IS_WIN,
      windowsHide: true,
      ...options,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), options.timeout ?? 15000);
    child.stdout?.on("data", (chunk) => (stdout += chunk));
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, stdout: "", stderr: "" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
  });
}

async function readText(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

/** Case-insensitive, code-unit order — the same order the Rust host uses. */
function byName(a, b) {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Serialize writes to one file, and make each one atomic. A browser close
 * sends a final save while the debounced save may still be running; without
 * ordering the older body could land last. The temp file makes a crash
 * mid-write leave the previous valid layout in place.
 */
const writeChains = new Map();

async function writeJsonFile(file, json) {
  let parsed;
  try {
    parsed = JSON.parse(json); // refuse to write anything that is not JSON
  } catch (error) {
    throw new Error(`invalid json: ${error.message}`);
  }
  const body = JSON.stringify(parsed, null, 2);
  const previous = writeChains.get(file) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, body, "utf8");
    await fs.rename(temp, file);
  });
  writeChains.set(file, next);
  try {
    await next;
  } finally {
    if (writeChains.get(file) === next) writeChains.delete(file);
  }
}

/** Wait for any queued writes to the layout file (shutdown / flush). */
async function flushWrites(file) {
  await (writeChains.get(file) ?? Promise.resolve()).catch(() => {});
}

function base64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

/* ------------------------------- opencode ------------------------------ */

const PLUGIN_LOCAL = path.join(HERE, "opencode-plugin");
const PLUGIN_SRC = existsSync(PLUGIN_LOCAL)
  ? PLUGIN_LOCAL
  : path.resolve(HERE, "..", "crates", "muis-shell", "opencode-plugin");

function opencodeConfigBase() {
  if (process.env.XDG_CONFIG_HOME) return process.env.XDG_CONFIG_HOME;
  if (process.env.HOME) return path.join(process.env.HOME, ".config");
  if (process.env.APPDATA) return process.env.APPDATA;
  return path.join(os.homedir(), ".config");
}

function pluginsDir() {
  return path.join(opencodeConfigBase(), "opencode", "plugins");
}

/** Write a plugin file when it is missing or already ours; never clobber. */
async function installPluginFile(target, source, marker) {
  const existing = await readText(target);
  if (existing && !existing.includes(marker)) return false;
  const body = await fs.readFile(source, "utf8");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, body, "utf8");
  return true;
}

async function installOpencodePlugin() {
  const dir = pluginsDir();
  const server = path.join(dir, "muis.js");
  await installPluginFile(server, path.join(PLUGIN_SRC, "muis.js"), "muis-plugin");
  await installPluginFile(path.join(dir, "muis-tui", "tui.js"), path.join(PLUGIN_SRC, "muis-tui.js"), "muis-tui-plugin");
  await fs.rm(path.join(dir, "muis.mjs"), { force: true }).catch(() => {});
  return server;
}

async function opencodeSessions(cwd) {
  const { ok, stdout } = await runTool(
    "opencode",
    ["session", "list", "--format", "json", "--max-count", "1000"],
    { cwd: cwd && existsSync(cwd) ? cwd : undefined },
  );
  if (!ok || !stdout.trim()) return [];
  try {
    const list = JSON.parse(stdout);
    return Array.isArray(list)
      ? list.map((entry) => ({
          id: String(entry.id ?? ""),
          title: String(entry.title ?? ""),
          directory: String(entry.directory ?? ""),
          projectId: String(entry.projectId ?? ""),
        }))
      : [];
  } catch {
    return [];
  }
}

/* -------------------------------- codex -------------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function codexHome() {
  const home = process.env.CODEX_HOME;
  if (home && home.trim()) return path.resolve(home);
  return path.join(os.homedir(), ".codex");
}

function rolloutId(file) {
  const match = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(
    file,
  );
  return match ? match[1] : "";
}

/** The first line of a rollout, without reading the whole transcript. */
async function firstLine(file) {
  let handle;
  try {
    handle = await fs.open(file, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function rolloutFiles(dir, out, depth = 0) {
  if (depth > 4 || out.length > 4_000) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "archived") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await rolloutFiles(full, out, depth + 1);
    } else if (entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
      let modified = 0;
      try {
        modified = (await fs.stat(full)).mtimeMs;
      } catch {
        continue;
      }
      out.push({ file: full, modified });
    }
  }
}

/**
 * Codex's own thread names. `session_index.jsonl` is append-only and a later
 * line for the same id wins (that is how a rename shows up); `thread_name`
 * is what the CLI displays instead of the first prompt.
 */
async function codexSessionTitles() {
  const titles = new Map();
  let text = "";
  try {
    text = await fs.readFile(path.join(codexHome(), "session_index.jsonl"), "utf8");
  } catch {
    return titles;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      const id = String(entry.id ?? entry.thread_id ?? entry.session_id ?? "");
      if (!UUID_RE.test(id)) continue;
      const title = typeof entry.thread_name === "string" ? entry.thread_name.trim() : "";
      if (title) titles.set(id, title);
    } catch {
      /* one malformed line must not hide the rest of the index */
    }
  }
  return titles;
}

/**
 * Codex sessions, newest first, for resuming a tab that never reported an
 * exact id. Only the first line of the newest rollouts is read.
 */
async function codexSessions() {
  const files = [];
  await rolloutFiles(path.join(codexHome(), "sessions"), files);
  files.sort((a, b) => b.modified - a.modified);
  const titles = await codexSessionTitles();
  const sessions = [];
  for (const { file } of files.slice(0, 400)) {
    const line = await firstLine(file);
    let id = "";
    let directory = "";
    try {
      const meta = JSON.parse(line);
      if (meta?.type === "session_meta") {
        const payload = meta.payload ?? meta;
        id = String(payload.id ?? "");
        directory = String(payload.cwd ?? "");
      }
    } catch {
      /* truncated rollout: fall back to the name */
    }
    if (!UUID_RE.test(id)) id = rolloutId(file);
    if (UUID_RE.test(id)) sessions.push({ id, title: titles.get(id) ?? "", directory });
  }
  return sessions;
}

/* --------------------------- file viewer --------------------------- */

/** Loopback viewer with a token and an allow-list, same rules as muis-core. */
const VIEWER_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  pdf: "application/pdf",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
};

let viewer = null;
let viewerPort = null;

function viewerInfo() {
  if (viewer) return viewer;
  const token = randomBytes(16).toString("hex");
  viewer = { token, allowed: new Set() };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/view") {
      res.writeHead(404).end("404 Not Found");
      return;
    }
    if (url.searchParams.get("t") !== viewer.token) {
      res.writeHead(403).end("403 Forbidden");
      return;
    }
    const file = url.searchParams.get("p") ?? "";
    if (!viewer.allowed.has(file)) {
      res.writeHead(403).end("403 Forbidden");
      return;
    }
    let body;
    try {
      body = readFileSync(file);
    } catch {
      res.writeHead(404).end("404 Not Found");
      return;
    }
    const ext = file.split(".").pop()?.toLowerCase() ?? "";
    const type = VIEWER_TYPES[ext] ?? "text/plain; charset=utf-8";
    if (type.startsWith("text/markdown")) body = Buffer.from(markdownPage(body.toString("utf8")));
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  });
  server.listen(0, "127.0.0.1");
  viewerPort = new Promise((resolve) => server.once("listening", () => resolve(server.address().port)));
  return viewer;
}

async function viewFile(pathArg) {
  const resolved = realpathSync(pathArg);
  const stat = statSync(resolved);
  if (!stat.isFile()) throw new Error(`${resolved} is not a file`);
  if (stat.size > 8 * 1024 * 1024) throw new Error("the viewer stops at 8 MB");
  const info = viewerInfo();
  info.allowed.add(resolved);
  const port = await viewerPort;
  return `http://127.0.0.1:${port}/view?t=${info.token}&p=${encodeURIComponent(resolved)}`;
}

/** Same tiny renderer the Rust host ships: headings, code fences, emphasis. */
function markdownPage(source) {
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>");
  const out = [];
  let code = false;
  for (const line of source.split(/\r?\n/)) {
    if (line.startsWith("```")) {
      out.push(code ? "</code></pre>" : "<pre><code>");
      code = !code;
      continue;
    }
    if (code) {
      out.push(esc(line));
      continue;
    }
    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) {
      out.push(`<h${head[1].length}>${inline(head[2])}</h${head[1].length}>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      continue;
    }
    if (!line.trim()) continue;
    out.push(`<p>${inline(line)}</p>`);
  }
  if (code) out.push("</code></pre>");
  return `<!doctype html><meta charset="utf-8"><style>
:root{color-scheme:dark}
body{margin:0;padding:24px 32px;background:#1d2023;color:#fcfcfc;font:15px/1.6 system-ui,sans-serif;max-width:900px}
h1,h2,h3{color:#3daee9;line-height:1.25}
code{background:#2d3237;padding:1px 4px;border-radius:3px}
pre{background:#232629;border:1px solid #3a4147;border-radius:6px;padding:12px;overflow:auto}
pre code{background:none;padding:0}
</style><body>${out.join("\n")}`;
}

/* ----------------------------- ports ----------------------------- */

/**
 * Listening ports owned by processes whose cwd is inside `cwd`, or null when
 * this host cannot see another process's cwd. Windows has no /proc; returning
 * [] would claim "no servers" and hide the feature instead of saying it is
 * unavailable.
 */
function listeningUnder(cwd) {
  if (process.platform !== "linux") return null;
  let base = cwd;
  try {
    base = realpathSync(cwd);
  } catch {
    /* keep the given path */
  }
  const listeners = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10 || cols[3] !== "0A") continue;
      const port = parseInt(cols[1].split(":").pop(), 16);
      const inode = Number(cols[9]);
      if (Number.isFinite(port) && inode > 0) listeners.push({ port, inode });
    }
  }
  const owners = new Map();
  let pids = [];
  try {
    pids = readdirSync("/proc");
  } catch {
    return [];
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let fds = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let target = "";
      try {
        target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match) owners.set(Number(match[1]), Number(pid));
    }
  }
  const prefix = base.endsWith("/") ? base : `${base}/`;
  const ports = new Set();
  for (const listener of listeners) {
    const pid = owners.get(listener.inode);
    if (!pid) continue;
    let dir = "";
    try {
      dir = readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      continue;
    }
    if (dir === base || dir.startsWith(prefix)) ports.add(listener.port);
  }
  return [...ports].sort((a, b) => a - b);
}

/* ---------------------------- worktrees ---------------------------- */

function slugifyWorktree(name) {
  const slug = String(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length >= 1 && slug.length <= 48 ? slug : null;
}

function gitOut(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error((result.stderr || "git failed").trim());
  return result.stdout ?? "";
}

function worktreeCreate(cwd, name) {
  const slug = slugifyWorktree(name);
  if (!slug) throw new Error("use letters or digits in the worktree name");
  const repo = gitOut(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const branch = `feature/${slug}`;
  const target = path.join(path.dirname(repo), ".worktrees", `${path.basename(repo)}-${slug}`);
  if (existsSync(target)) throw new Error(`${target} already exists`);
  if (gitOut(repo, ["branch", "--list", branch]).trim()) {
    throw new Error(`branch ${branch} already exists`);
  }
  const base = gitOut(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  mkdirSync(path.dirname(target), { recursive: true });
  gitOut(repo, ["worktree", "add", "-b", branch, target, base]);
  return target;
}

/* ------------------------------ parity helpers ----------------------------- */

/** Theme packs from `<config>/themes/*.json`, same validation as muis-core. */
function themePacks() {
  const dir = path.join(configDir(), "themes");
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const isHex = (v) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
  const packs = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, entry), "utf8"));
      if (typeof raw.name !== "string" || !raw.name.trim()) continue;
      if (!isHex(raw.accent) || !isHex(raw.accent2) || !isHex(raw.green)) continue;
      packs.push({
        name: raw.name.trim(),
        spec: {
          accent: raw.accent,
          accent2: raw.accent2,
          green: raw.green,
          promptPath: isHex(raw.promptPath) ? raw.promptPath : raw.green,
        },
      });
    } catch {
      /* one broken pack must not hide the others */
    }
  }
  return packs;
}

/** Drop CSI/OSC sequences before matching, like muis-daemon::history. */
function stripAnsi(text) {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
}

/** Case-insensitive search over saved scrollback. */
function searchHistory(dir, query, limit) {
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle || limit <= 0) return [];
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const hits = [];
  for (const entry of entries.sort()) {
    if (!(entry.endsWith(".log") || entry.endsWith(".log.1"))) continue;
    const session = entry.replace(/\.log(\.1)?$/, "");
    let text = "";
    try {
      text = readFileSync(path.join(dir, entry), "utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const clean = stripAnsi(lines[i]);
      if (clean.toLowerCase().includes(needle)) {
        hits.push({ session, line: i + 1, text: clean.replace(/\s+$/, "") });
        if (hits.length >= limit) return hits;
      }
    }
  }
  return hits;
}

/* ---------------------------- codex integration ---------------------------- */

/** The argv Codex should run: this same script in its hidden helper mode. */
function codexHelperCommand(flags) {
  return [process.execPath, fileURLToPath(import.meta.url), ...flags];
}

/**
 * Opt-in Codex wiring. Only the legacy `notify` entry is written, and only
 * when the file has none: an existing hook (another notifier, a user script)
 * is never replaced. Lifecycle hooks are returned as directions because
 * their schema changes; the user can paste them next to `notify`.
 *
 * `notify` accepts a JSON array as TOML, so no TOML parser is needed.
 */
async function setupCodexHook() {
  const file = path.join(codexHome(), "config.toml");
  const existing = await readText(file);
  const notify = codexHelperCommand(["--muis-notify", "--body", "done"]);
  const hook = codexHelperCommand(["--muis-notify", "--hook"]);
  const result = {
    path: file,
    notify,
    hook,
    hooks: {
      SessionStart: hook,
      UserPromptSubmit: hook,
      Stop: hook,
      SessionEnd: hook,
    },
    directions:
      "Codex config: add notify = <notify> for turn completions, and the " +
      "SessionStart/UserPromptSubmit/Stop/SessionEnd hook commands for exact " +
      "thread binding. Existing hooks are left untouched; remove the line to undo.",
  };
  if (/^\s*notify\s*=/m.test(existing)) {
    return { ...result, changed: false, reason: "notify is already configured" };
  }
  const line = `notify = ${JSON.stringify(notify)}`;
  // A bare key after a `[table]` header belongs to that table. Insert at the
  // root, before the first header, so the hook actually applies.
  const firstTable = existing.search(/^\s*\[/m);
  const body = !existing
    ? `${line}\n`
    : firstTable < 0
      ? `${existing.replace(/\s*$/, "")}\n${line}\n`
      : `${existing.slice(0, firstTable).replace(/\s*$/, "")}\n${line}\n\n${existing.slice(firstTable)}`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, body, "utf8");
  await fs.rename(temp, file);
  log("info", `codex notify hook written to ${file}`);
  return { ...result, changed: true };
}

/* --------------------------------- rpc --------------------------------- */

async function rpc(method, args, state) {
  switch (method) {
    case "ping":
      return "pong";
    case "worker_available":
      return true;
    case "is_test_mode":
      return state.testmode;
    case "default_shell":
      return defaultShell();
    case "default_cwd":
      return os.homedir();
    case "live_test_command":
      return null;
    case "log_path":
      return LOG_FILE;
    case "debug_report":
      log("debug", `frontend report: ${args?.json ?? ""}`);
      return null;

    case "view_file":
      return viewFile(String(args?.path ?? ""));

    case "list_ports":
      return listeningUnder(String(args?.cwd ?? "/"));

    case "worktree_create":
      return worktreeCreate(String(args?.cwd ?? ""), String(args?.name ?? ""));

    case "theme_packs":
      return themePacks();

    case "search_history":
      return searchHistory(
        path.join(stateDir(), "history"),
        args?.query ?? "",
        Math.max(1, Math.min(200, Number(args?.limit) || 20)),
      );

    case "config_load":
      return readText(path.join(configDir(), "muis.json"));
    case "config_save":
      if (!state.testmode) await writeJsonFile(path.join(configDir(), "muis.json"), args?.json ?? "{}");
      return null;
    case "sessions_load":
      return state.testmode ? "" : readText(path.join(stateDir(), "sessions.json"));
    case "sessions_save":
      if (!state.testmode) await writeJsonFile(path.join(stateDir(), "sessions.json"), args?.json ?? "{}");
      return null;
    case "sessions_flush":
      if (!state.testmode) await flushWrites(path.join(stateDir(), "sessions.json"));
      return null;

    case "codex_notify_command":
      return codexHelperCommand(["--muis-notify", "--body", "done"]);
    case "codex_hook_setup":
      return setupCodexHook();
    case "codex_standalone_set": {
      if (state.testmode) return { path: path.join(codexHome(), "config.toml"), edit: "skipped" };
      return setStandalone(codexHome(), Boolean(args?.enabled));
    }
    case "codex_hook_check": {
      if (!state.socketName) return { ok: false, code: null, stderr: "the host socket is not ready" };
      const result = await runTool(
        process.execPath,
        [fileURLToPath(import.meta.url), "--muis-notify", "--check", "--socket", state.socketName],
        { shell: false, timeout: 5000 },
      );
      return {
        ok: result.ok,
        code: result.ok ? 0 : 1,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      };
    }

    case "git_branch": {
      const cwd = args?.cwd;
      const { ok, stdout } = await runTool("git", ["branch", "--show-current"], {
        cwd: cwd && existsSync(cwd) ? cwd : undefined,
        timeout: 5000,
      });
      return ok ? stdout.trim() : "";
    }

    case "opencode_sessions":
      return opencodeSessions(args?.cwd);

    case "codex_sessions":
      return codexSessions();

    case "install_opencode_plugin":
      return installOpencodePlugin();

    case "list_subdirs": {
      const limit = Math.min(Number(args?.limit ?? 50), 50);
      try {
        const entries = await fs.readdir(args?.path ?? "", { withFileTypes: true });
        return entries
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !entry.name.startsWith("$"))
          .map((entry) => entry.name)
          .sort(byName)
          .slice(0, limit);
      } catch {
        return [];
      }
    }

    case "list_dir": {
      try {
        const entries = await fs.readdir(args?.path ?? "", { withFileTypes: true });
        return entries
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !entry.name.startsWith("$"))
          .map((entry) => ({ name: entry.name, path: path.join(args.path, entry.name), dir: true }))
          .sort((a, b) => byName(a.name, b.name))
          .slice(0, 500);
      } catch {
        return [];
      }
    }

    case "open_url": {
      const url = String(args?.url ?? "");
      if (!/^https?:\/\//.test(url)) throw new Error("only http(s) URLs can be opened");
      const [, command, commandArgs] = IS_WIN
        ? [null, "cmd", ["/c", "start", "", url]]
        : process.platform === "darwin"
          ? [null, "open", [url]]
          : [null, "xdg-open", [url]];
      spawn(command, commandArgs, { windowsHide: true, detached: true, stdio: "ignore" }).unref();
      return null;
    }

    case "worker_spawn":
    case "worker_send":
    case "worker_stop":
      throw new Error("worker commands are served over /ws in browser mode");

    default:
      throw new Error(`unknown command: ${method}`);
  }
}

/* ------------------------------ websocket ------------------------------ */

async function ensureShims(scriptPath) {
  const dir = path.join(stateDir(), "bin");
  await fs.mkdir(dir, { recursive: true });
  const line = (flags) => `@echo off\r\n"${process.execPath}" "${scriptPath}"${flags} %*\r\n`;
  await fs.writeFile(path.join(dir, "muis.cmd"), line(""), "utf8");
  await fs.writeFile(path.join(dir, "muis-notify.cmd"), line(" --muis-notify"), "utf8");
  await fs.writeFile(path.join(dir, "muis-agent.cmd"), line(" --muis-agent"), "utf8");
  return dir;
}

function createPool(send, socketName, extraEnv = {}) {
  /** session id -> Map(pty id -> pty) */
  const sessions = new Map();
  /** pty id -> recent output, so a second surface attaches with a screen. */
  const recent = new Map();
  const recentSize = new Map();
  const RECENT_LIMIT = 256 * 1024;

  function session(sessionId) {
    let map = sessions.get(sessionId);
    if (!map) {
      map = new Map();
      sessions.set(sessionId, map);
    }
    return map;
  }

  function emit(sessionId, frame) {
    send({ session_id: sessionId, frame });
  }

  function spawnPty(sessionId, msg, reply) {
    const map = session(sessionId);
    if (map.has(msg.pty_id)) {
      // Another surface already owns this exact tab. Reuse it instead of
      // starting a second agent; replay recent output to the new surface and
      // ack so it marks the pty live.
      const buffered = recent.get(msg.pty_id);
      if (buffered?.length) {
        reply?.({
          type: "output",
          pty_id: msg.pty_id,
          data_b64: Buffer.concat(buffered).toString("base64"),
        });
      }
      reply?.({ type: "spawned", pty_id: msg.pty_id });
      return;
    }
    const shell = msg.shell || defaultShell();
    if (msg.cwd && !existsSync(msg.cwd)) {
      // A restored tab can point at a folder that was renamed or deleted.
      // Say so instead of spawning a shell somewhere unexpected.
      const message = `spawn failed: working directory does not exist: ${msg.cwd}`;
      log("warn", message);
      emit(sessionId, { type: "error", pty_id: msg.pty_id, message });
      return;
    }
    let pty;
    try {
      pty = nodePty.spawn(shell, shellIntegrationArgs(shell), {
        name: "xterm-256color",
        cols: msg.cols || 80,
        rows: msg.rows || 24,
        cwd: msg.cwd || os.homedir(),
        env: {
          ...process.env,
          ...extraEnv,
          TERM: "xterm-256color",
          TERM_PROGRAM: "muis",
          MUIS_TAB_ID: msg.pty_id,
          MUIS_SOCKET: socketName,
        },
      });
    } catch (error) {
      log("warn", `pty spawn failed (${msg.cwd ?? "default cwd"}, ${shell}): ${error.message}`);
      emit(sessionId, { type: "error", pty_id: msg.pty_id, message: `spawn failed: ${error.message}` });
      return;
    }
    map.set(msg.pty_id, pty);
    emit(sessionId, { type: "spawned", pty_id: msg.pty_id });

    pty.onData((data) => {
      let chunks = recent.get(msg.pty_id);
      if (!chunks) {
        chunks = [];
        recent.set(msg.pty_id, chunks);
      }
      chunks.push(Buffer.from(data));
      let size = (recentSize.get(msg.pty_id) ?? 0) + data.length;
      while (size > RECENT_LIMIT && chunks.length > 1) size -= chunks.shift().length;
      recentSize.set(msg.pty_id, size);
      emit(sessionId, { type: "output", pty_id: msg.pty_id, data_b64: base64(data) });
    });
    pty.onExit(({ exitCode }) => {
      map.delete(msg.pty_id);
      recent.delete(msg.pty_id);
      recentSize.delete(msg.pty_id);
      emit(sessionId, { type: "exited", pty_id: msg.pty_id, code: exitCode ?? null });
    });
  }

  return {
    frame(text, reply) {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (message.op === "spawn") {
        session(message.session_id); // a session with no ptys yet
      } else if (message.op === "send") {
        let line;
        try {
          line = JSON.parse(message.line);
        } catch {
          return;
        }
        const map = session(message.session_id);
        if (line.type === "spawn") spawnPty(message.session_id, line, reply);
        else if (line.type === "write") {
          const pty = map.get(line.pty_id);
          if (!pty) return;
          pty.write(Buffer.from(String(line.data_b64 ?? ""), "base64").toString("utf8"));
        } else if (line.type === "resize") {
          const pty = map.get(line.pty_id);
          if (pty && line.cols > 0 && line.rows > 0) pty.resize(line.cols, line.rows);
        } else if (line.type === "kill") {
          map.get(line.pty_id)?.kill();
          map.delete(line.pty_id);
        }
      } else if (message.op === "stop") {
        this.stop(message.session_id);
      }
    },

    stop(sessionId) {
      const map = sessions.get(sessionId);
      if (!map) return;
      for (const pty of map.values()) {
        try {
          pty.kill();
        } catch {
          /* already gone */
        }
      }
      sessions.delete(sessionId);
    },

    stopAll() {
      for (const sessionId of [...sessions.keys()]) this.stop(sessionId);
    },
  };
}

/* --------------------------- daemon attach --------------------------- */

/** Same default socket as `muis_daemon::default_socket()`. */
function daemonSocketPath(options) {
  if (options.daemon && options.daemon !== "auto" && options.daemon !== "off") {
    return options.daemon;
  }
  if (process.env.MUIS_DAEMON_SOCKET) return process.env.MUIS_DAEMON_SOCKET;
  const base = process.env.XDG_RUNTIME_DIR || path.join(os.tmpdir(), `muis-${process.env.USER ?? "default"}`);
  return path.join(base, "muis", "daemon.sock");
}

/**
 * One shared daemon connection for every browser tab, like the native shell.
 * Returns null when the daemon is not listening, so the caller falls back to
 * the per-tab pool.
 */
function connectDaemon(socketPath, onFrame) {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    let pending = null;
    const socket = createConnection(socketPath);

    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    socket.on("connect", () => {
      socket.write(JSON.stringify({ type: "hello", role: "client" }) + "\n");
      finish({
        request(message) {
          pending = ["spawn", "send", "stop"].includes(message.type) ? message.session : null;
          socket.write(JSON.stringify(message) + "\n");
        },
        close() {
          socket.destroy();
        },
      });
    });
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
    socket.on("data", (chunk) => {
      buffer += chunk;
      let cut;
      while ((cut = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 1);
        if (!line.trim()) continue;
        let reply;
        try {
          reply = JSON.parse(line);
        } catch {
          continue;
        }
        if (reply.type === "event") {
          onFrame({ session_id: reply.session_id, frame: reply.frame });
        } else if (reply.type === "error" && pending) {
          onFrame({
            session_id: pending,
            frame: { type: "error", pty_id: "", message: reply.message },
          });
          pending = null;
        }
      }
    });
  });
}

/** One browser tab's half of the shared daemon connection. */
function daemonFrame(daemon, subscribed, text, readOnly) {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (message.op === "spawn") {
    subscribed.add(message.session_id);
    daemon.request({ type: "spawn", session: message.session_id });
  } else if (message.op === "send") {
    if (readOnly) return;
    daemon.request({ type: "send", session: message.session_id, line: message.line });
  } else if (message.op === "stop") {
    if (readOnly) return;
    subscribed.delete(message.session_id);
    daemon.request({ type: "stop", session: message.session_id });
  }
}

/* --------------------------- CLI helper modes --------------------------- */

const DEFAULT_SOCKET = () => `muis-notify-${process.env.USER ?? process.env.USERNAME ?? "default"}`;

function pipePathFor(name) {
  return IS_WIN ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
}

async function sendToPipe(socketName, payload) {
  return new Promise((resolve) => {
    const connection = createConnection(pipePathFor(socketName), () => {
      connection.end(JSON.stringify(payload) + "\n");
      resolve(true);
    });
    connection.on("error", () => resolve(false));
    connection.on("data", () => {});
  });
}

/** `--flag value` pairs plus bare flags, mirroring the Rust CLI parsers. */
function parseFlags(argv) {
  const flags = {};
  let i = 0;
  const value = (name) => {
    const next = argv[++i];
    if (next === undefined) throw new Error(`${name} needs a value`);
    return next;
  };
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--running") flags.running = true;
    else if (arg === "--hook") flags.hook = true;
    else if (arg === "--check") flags.check = true;
    else if (arg === "--resumed") flags.resumed = true;
    else if (arg === "--title") flags.title = value("--title");
    else if (arg === "--body") flags.body = value("--body");
    else if (arg === "--tab") flags.tab = value("--tab");
    else if (arg === "--socket") flags.socket = value("--socket");
    else if (arg === "--session") flags.session = value("--session");
    else if (arg === "--dir") flags.dir = value("--dir");
    else if (arg === "--agent") flags.agent = value("--agent");
    else if (arg === "--model") flags.model = value("--model");
    else if (arg === "--urgency") flags.urgency = Number(value("--urgency"));
    else if (arg === "--todo-done") flags.todoDone = Number(value("--todo-done"));
    else if (arg === "--todo-total") flags.todoTotal = Number(value("--todo-total"));
    else if (arg.startsWith("-")) throw new Error(`unknown argument: ${arg}`);
    // Bare positionals: agent uses `session <id>`, and Codex appends its own
    // event JSON when it calls the notify CLI, so extras are ignored.
    else (flags.rest ??= []).push(arg);
  }
  return flags;
}

function tabFrom(flags) {
  return flags.tab ?? process.env.MUIS_TAB_ID ?? undefined;
}

/** Codex reports ids as bare UUIDs; opencode as ses_. */
function validAgentSession(id) {
  return typeof id === "string" &&
    (/^ses_[A-Za-z0-9]+$/.test(id) || UUID_RE.test(id));
}

/** Read a hook payload from stdin. Bounded so a closed pipe cannot hang. */
function readStdin(timeoutMs = 800) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let text = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(text);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
      if (text.length > 64 * 1024) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

/**
 * Map a Codex lifecycle payload to one muis report.
 *
 * Codex's `notify` hook passes `agent-turn-complete` with `thread-id` on
 * argv; the newer lifecycle hooks (`SessionStart`, `UserPromptSubmit`,
 * `Stop`, `SessionEnd`) pass JSON on stdin. Accept both shapes so a brand-new
 * or resumed thread is bound before its first completed turn.
 */
function codexEvent(raw) {
  if (!raw) return null;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  const type = String(
    payload.type ?? payload.hook_event_name ?? payload.hookEventName ?? payload.event ?? "",
  )
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  const id = String(
    payload["thread-id"] ?? payload.thread_id ?? payload.threadId ??
      payload.session_id ?? payload.sessionId ?? "",
  );
  const session = UUID_RE.test(id) ? id : "";
  const directory = typeof payload.cwd === "string" ? payload.cwd
    : typeof payload.working_directory === "string" ? payload.working_directory
    : undefined;
  const report = {
    agent: "codex",
    ...(session ? { session } : {}),
    ...(directory ? { directory } : {}),
  };
  if (type === "agentturncomplete" || type === "turncomplete" || type === "stop" ||
      type === "agentstop") {
    return session ? { kind: "agent-session", state: "done", ...report } : null;
  }
  if (type.includes("sessionend")) return { kind: "agent-session", clear: true };
  if (type.includes("sessionstart")) {
    return session ? { kind: "agent-session", ...report } : null;
  }
  if (type.includes("userpromptsubmit") || type.includes("promptsubmit") ||
      type.includes("turnstart")) {
    return session ? { kind: "agent-activity", state: "running", ...report } : null;
  }
  return null;
}

/** `--muis-notify`: the toast/activity client the opencode plugin calls. */
async function notifyMode(argv) {
  const flags = parseFlags(argv);
  const socketName = flags.socket || process.env.MUIS_SOCKET || DEFAULT_SOCKET();
  const tab = tabFrom(flags);
  if (flags.check) {
    // Delivery check: prove the hook can reach a running muis without
    // touching any tab binding. The UI shows it as a normal notification.
    const ok = await sendToPipe(socketName, {
      kind: "notify",
      title: "muis",
      body: "Codex hook delivery works",
      ...(tab ? { tab_id: tab } : {}),
    });
    if (!ok) console.error(`muis: could not reach the running instance (socket ${socketName})`);
    return ok ? 0 : 1;
  }
  const jsonArg = (flags.rest ?? []).find((arg) => arg.startsWith("{"));
  const raw = jsonArg ?? (flags.hook ? await readStdin() : "");
  const event = codexEvent(raw);

  const body = flags.body ?? (event?.state === "done" ? "Codex finished a turn" : "");
  let sent = false;
  if (flags.running) {
    sent = await sendToPipe(socketName, {
      kind: "agent-activity",
      state: "running",
      ...(tab ? { tab_id: tab } : {}),
      ...(flags.session ? { session: flags.session } : {}),
    });
  } else if (body || flags.title) {
    sent = await sendToPipe(socketName, {
      kind: "notify",
      ...(flags.title ? { title: flags.title } : {}),
      body,
      ...(tab ? { tab_id: tab } : {}),
      ...(flags.urgency !== undefined && !Number.isNaN(flags.urgency) ? { urgency: flags.urgency } : {}),
      ...(flags.session ? { session: flags.session } : {}),
    });
  }

  if (event) {
    const payload = {
      ...event,
      ...(tab ? { tab_id: tab } : {}),
    };
    sent = (await sendToPipe(socketName, payload)) || sent;
  }
  if (!sent) {
    console.error(`muis: could not reach the running instance (socket ${socketName})`);
    return 1;
  }
  return 0;
}

/** `--muis-agent`: report which agent session a tab is showing. */
async function agentMode(argv) {
  const flags = parseFlags(argv);
  const socketName = flags.socket || process.env.MUIS_SOCKET || DEFAULT_SOCKET();
  const [command, first] = flags.rest ?? [];
  const tab = tabFrom(flags);
  const route = (payload) => sendToPipe(socketName, {
    ...payload,
    ...(tab ? { tab_id: tab } : {}),
  });

  let payload;
  if (command === "clear") {
    if (first !== undefined) {
      console.error("muis-agent: clear takes no session id");
      return 2;
    }
    payload = { kind: "agent-session" };
  } else if (command === "session") {
    if (!validAgentSession(first)) {
      console.error(`muis-agent: not a session id: ${first ?? ""}`);
      return 2;
    }
    payload = {
      kind: "agent-session",
      session: first,
      ...(flags.dir ? { directory: flags.dir } : {}),
      ...(Number.isFinite(flags.todoDone) ? { todo_done: flags.todoDone } : {}),
      ...(Number.isFinite(flags.todoTotal) ? { todo_total: flags.todoTotal } : {}),
    };
  } else if (command === "report") {
    const state = String(first ?? "");
    if (!["working", "blocked", "done", "idle"].includes(state)) {
      console.error(`muis-agent: unknown state: ${state}`);
      return 2;
    }
    if (flags.session && !validAgentSession(flags.session)) {
      console.error(`muis-agent: not a session id: ${flags.session}`);
      return 2;
    }
    payload = {
      kind: "agent-state",
      state,
      ...(flags.agent ? { agent: flags.agent } : {}),
      ...(flags.model ? { model: flags.model } : {}),
      ...(flags.session ? { session: flags.session } : {}),
      ...(flags.resumed ? { resumed: true } : {}),
    };
  } else if (command === "open") {
    if (!/^https?:\/\//.test(first ?? "")) {
      console.error("muis-agent: open needs an http(s) URL");
      return 2;
    }
    payload = {
      kind: "open-url",
      url: first,
      ...(flags.session ? { session: flags.session } : {}),
    };
  } else if (command === "view") {
    if (!first) {
      console.error("muis-agent: view needs a path");
      return 2;
    }
    let url;
    try {
      url = await viewFile(first);
    } catch (error) {
      console.error(`muis-agent: ${error.message}`);
      return 2;
    }
    payload = {
      kind: "open-url",
      url,
      ...(flags.session ? { session: flags.session } : {}),
    };
  } else {
    console.error(
      "usage: muis-agent session <ID> [--dir DIR] [--todo-done N] [--todo-total N]\n" +
        "       muis-agent clear\n" +
        "       muis-agent report <working|blocked|done|idle> [--agent NAME] [--model NAME] [--session ID] [--resumed]\n" +
        "       muis-agent open <URL> | view <PATH>",
    );
    return 2;
  }
  if (!(await route(payload))) {
    console.error(`muis-agent: could not reach muis (socket ${socketName})`);
    return 1;
  }
  return 0;
}

/* -------------------------------- http --------------------------------- */

const MIME = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  webmanifest: "application/manifest+json",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  map: "application/json",
  wasm: "application/wasm",
};

function contentType(file) {
  return MIME[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";
}

function hostAllowed(host) {
  if (!host) return true;
  const name = host.replace(/:\d+$/, "");
  return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(name);
}

/** Reply with an explicit length, so a loopback client needs no chunk parser. */
function send(res, status, headers, body) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""));
  res.writeHead(status, { ...headers, "content-length": buffer.length });
  res.end(buffer);
}

function tokenMatches(expected, given) {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

function requestToken(req, url) {
  return url.searchParams.get("t") ?? req.headers["x-muis-token"];
}

async function main() {
  const argv = process.argv.slice(2);
  // Hidden modes: the opencode plugin and `muis-notify` call this same script
  // through the shims created below, exactly like the single-binary Rust host.
  if (argv[0] === "--muis-notify") process.exit(await notifyMode(argv.slice(1)));
  if (argv[0] === "--muis-agent") process.exit(await agentMode(argv.slice(1)));

  const options = parseArgs(argv);
  const token = randomBytes(16).toString("hex");
  const user = process.env.USER ?? process.env.USERNAME ?? "default";
  const socketName = (() => {
    const base = process.env.MUIS_SOCKET_NAME || `muis-notify-${user}`;
    return options.testmode ? `${base}-testmode` : base;
  })();

  const state = { testmode: options.testmode, socketName };
  const clients = new Set();
  /** The one in-process pool (no daemon); every surface attaches to it. */
  let sharedPool = null;

  // In daemon mode every browser tab shares one worker pool, so closing a
  // tab only detaches. Without a daemon (Windows, or none running) the old
  // per-tab pool stays authoritative.
  const daemonSubs = new Map();
  let daemon = null;
  if (!IS_WIN && !options.testmode && options.daemon !== "off") {
    daemon = await connectDaemon(daemonSocketPath(options), (event) => {
      for (const [ws, subscribed] of daemonSubs) {
        if (subscribed.has(event.session_id) && ws.readyState === 1) {
          ws.send(JSON.stringify(event));
        }
      }
    });
    log("info", daemon ? "browser tabs attach to muis-daemon" : "muis-daemon unavailable; each tab owns its ptys");
  }

  // A tab must be able to run `muis-notify --body done`, and the opencode
  // plugin needs `MUIS_BIN` to point at something it can spawn. Windows cannot
  // spawn a `.cmd` without a shell, which the plugin asks for on win32.
  const shimDir = IS_WIN ? await ensureShims(fileURLToPath(import.meta.url)) : null;
  const ptyEnv = shimDir
    ? {
        PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
        MUIS_BIN: path.join(shimDir, "muis.cmd"),
      }
    : {};

  // Without a daemon, all browser surfaces share one pool: a second window
  // reattaches to the same tab ids instead of starting duplicate agents. The
  // ptys live until the host exits, not until one surface closes.
  if (!daemon) {
    sharedPool = createPool((frame) => {
      const text = JSON.stringify(frame);
      for (const client of clients) {
        if (client.readyState === 1) client.send(text);
      }
    }, socketName, ptyEnv);
  }

  // CLI notifications (`muis-notify`, `muis-agent`, the opencode plugin)
  // reach the host over one local socket and fan out to every open tab.
  const pipePath = IS_WIN
    ? `\\\\.\\pipe\\${socketName}`
    : path.join(os.tmpdir(), `${socketName}.sock`);
  if (!IS_WIN) await fs.rm(pipePath, { force: true }).catch(() => {});
  createPipeServer((connection) => {
    let buffer = "";
    connection.on("data", (chunk) => (buffer += chunk));
    connection.on("end", () => {
      const line = buffer.trim().split("\n")[0];
      if (!line) return;
      try {
        const request = JSON.parse(line);
        const kind = request.kind;
        const name =
          kind === "agent-session" ? "muis-agent-session"
            : kind === "agent-activity" ? "muis-agent-activity"
              : kind === "agent-state" ? "muis-agent-state"
                : kind === "open-url" ? "muis-open-url"
                  : "muis-notify";
        const frame = JSON.stringify({ event: name, payload: request });
        for (const client of clients) if (client.readyState === 1) client.send(frame);
      } catch {
        /* malformed request: ignore, same as the Rust host */
      }
    });
    connection.on("error", () => {});
  })
    .on("error", (error) => log("warn", `notify pipe unavailable (${socketName}): ${error.message}`))
    .listen(pipePath);

  const wss = new WebSocketServer({ noServer: true });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${server.address()?.port ?? 0}`);
    if (!hostAllowed(req.headers.host)) {
      send(res, 403, {}, "host not allowed");
      return;
    }
    const origin = req.headers.origin;
    if (origin && !origin.endsWith(`:${server.address()?.port}`)) {
      send(res, 403, {}, "origin not allowed");
      return;
    }

    // Unauthenticated on purpose: the launcher must tell "another muis" from
    // an unrelated app before deciding to reuse a busy port. It exposes no
    // token and no files.
    if (url.pathname === "/identity") {
      send(res, 200, { "content-type": "application/json" }, JSON.stringify({
        app: "muis",
        host: "node",
        pid: process.pid,
        port: server.address()?.port ?? null,
      }));
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/rpc/")) {
      if (!tokenMatches(token, requestToken(req, url))) {
        send(res, 401, {}, "bad token");
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        let args = {};
        if (body.trim()) {
          try {
            args = JSON.parse(body);
          } catch {
            send(res, 400, {}, "invalid json");
            return;
          }
        }
        const method = url.pathname.slice("/rpc/".length);
        try {
          const value = await rpc(method, args, state);
          send(res, 200, { "content-type": "application/json" }, JSON.stringify(value ?? null));
        } catch (error) {
          log("warn", `rpc ${method} failed: ${error.message}`);
          send(res, 500, {}, error.message);
        }
      });
      return;
    }

    if (url.pathname === "/healthz") {
      send(res, 200, { "content-type": "text/plain" }, "ok");
      return;
    }

    // Static bundle, with the serve flag injected into index.html.
    const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    if (relative.includes("..")) {
      send(res, 404, {}, "not found");
      return;
    }
    const file = path.join(options.root, relative);
    let body;
    try {
      body = await fs.readFile(file);
    } catch {
      send(res, 404, {}, "not found");
      return;
    }
    const headers = { "content-type": contentType(file) };
    if (relative === "index.html") {
      const boot = `<script>window.__MUIS_SERVE__={"token":"${token}"};</script>`;
      body = Buffer.from(body.toString("utf8").replace("</head>", `${boot}</head>`));
      headers["cache-control"] = "no-store";
    } else if (relative.startsWith("assets/")) {
      headers["cache-control"] = "public, max-age=31536000, immutable";
    } else {
      headers["cache-control"] = "no-store";
    }
    send(res, 200, headers, body);
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${server.address()?.port ?? 0}`);
    if (
      url.pathname !== "/ws" ||
      !hostAllowed(req.headers.host) ||
      !tokenMatches(token, requestToken(req, url))
    ) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.muisSpectate = url.searchParams.get("spectate") === "1";
      wss.emit("connection", ws);
    });
  });

  wss.on("connection", (ws) => {
    clients.add(ws);
    const readOnly = Boolean(ws.muisSpectate);
    if (daemon) {
      const subscribed = new Set();
      daemonSubs.set(ws, subscribed);
      ws.on("message", (data) => daemonFrame(daemon, subscribed, String(data), readOnly));
      ws.on("close", () => {
        clients.delete(ws);
        daemonSubs.delete(ws);
        log("info", "browser tab detached; its ptys stay with muis-daemon");
      });
      ws.on("error", () => {});
      return;
    }
    ws.on("message", (data) => {
      if (readOnly) {
        let message;
        try {
          message = JSON.parse(String(data));
        } catch {
          return;
        }
        if (message.op === "send" || message.op === "stop") return;
      }
      sharedPool?.frame(String(data), (frame) => {
        if (ws.readyState === 1) ws.send(JSON.stringify(frame));
      });
    });
    ws.on("close", () => {
      clients.delete(ws);
      log("info", "browser surface detached; its ptys stay with the host");
    });
    ws.on("error", () => {});
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });

  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/?t=${token}`;
  console.log(`muis serve: ${url}`);
  console.log(`state:     ${stateDir()}`);
  if (!existsSync(path.join(options.root, "index.html"))) {
    console.log(`warning:    no index.html in ${options.root}`);
  }
  log("info", `serving on port ${port}`);

  if (options.open) {
    openBrowser(url, { app: options.app });
  }

  const shutdown = async () => {
    sharedPool?.stopAll();
    sharedPool = null;
    for (const ws of clients) ws.terminate();
    daemon?.close();
    server.close();
    // A close can arrive right after the final save; let it land.
    await flushWrites(path.join(stateDir(), "sessions.json")).catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(`muis-server: ${error.message}`);
  process.exit(1);
});
