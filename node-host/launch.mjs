#!/usr/bin/env node
/**
 * One command to start muis: keep the frontend bundle current, make sure the
 * host's dependencies exist, then hand off to `muis-server.mjs`.
 *
 * The host serves `src-ui/dist` from disk, so a UI change needs a build before
 * it shows up. Doing it here means the daily "open muis" step is one command
 * and the bundle can never be stale.
 *
 *   node node-host/launch.mjs [--port N] [--no-open] [--tab|--app|--native]
 *                              [--testmode] [--root DIR]
 *
 * A default port is supplied (7800) so a bookmark keeps working across runs;
 * pass `--port` to override, or `--port 0` to let the OS choose. Windows
 * defaults to the native window; `--app` uses Edge/Chrome app mode and
 * `--tab` forces a normal browser tab.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBrowser } from "./open.mjs";
import { openNativeWindow, waitForNativePage } from "./native.mjs";

const IS_WIN = process.platform === "win32";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const UI = path.join(REPO, "src-ui");
const HOST = path.join(HERE, "muis-server.mjs");
const DEFAULT_PORT = 7800;
const USAGE = `usage: muis [--port N] [--no-open] [--tab|--app|--native]
            [--testmode] [--root DIR]

  --port N          listen port (default: 7800; 0 lets the OS choose)
  --no-open         run the host without opening a window
  --native          open a native WebView2/WebKit window (default on Windows)
  --app             open an Edge/Chrome app window instead
  --tab             open a normal browser tab
  --testmode        fresh sessions, nothing persisted
  --root DIR        frontend bundle directory
  --notify-command  print the Codex notify entry for this install`;

/** A published package ships the built bundle inside the package. */
const PACKED_DIST = path.join(HERE, "dist");
/** A source checkout builds it under `src-ui`. */
const SOURCE_DIST = path.join(UI, "dist");

/**
 * The frontend bundle to serve. A published install carries it next to this
 * script; a checkout falls back to `src-ui/dist`. `MUIS_UI_DIST` still wins.
 */
export function resolveDist() {
  if (process.env.MUIS_UI_DIST) return process.env.MUIS_UI_DIST;
  if (existsSync(path.join(PACKED_DIST, "index.html"))) return PACKED_DIST;
  return SOURCE_DIST;
}

/**
 * Whether this is a source checkout (which may need a build and a dependency
 * install) rather than an installed package (which already has both).
 */
export function isCheckout() {
  return existsSync(path.join(HERE, "package-lock.json")) && existsSync(UI);
}

/** Newest mtime (ms) under `target`, or 0 when it does not exist. */
export function newestMtime(target) {
  let newest = 0;
  const visit = (file) => {
    let stat;
    try {
      stat = statSync(file);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of readdirNames(file)) visit(path.join(file, entry));
    } else if (stat.mtimeMs > newest) {
      newest = stat.mtimeMs;
    }
  };
  visit(target);
  return newest;
}

function readdirNames(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Whether the bundle must be rebuilt: missing, or older than anything that
 * feeds it. Pure apart from the filesystem, so it is testable directly.
 */
export function needsBuild({ dist, sources }) {
  const index = path.join(dist, "index.html");
  if (!existsSync(index)) return true;
  const built = statSync(index).mtimeMs;
  return sources.some((source) => newestMtime(source) > built);
}

/** The files that make `src-ui/dist` out of date when they change. */
function uiSources() {
  const candidates = [
    path.join(UI, "src"),
    path.join(UI, "index.html"),
    path.join(UI, "package.json"),
    path.join(UI, "package-lock.json"),
    path.join(UI, "tsconfig.json"),
    path.join(UI, "vite.config.ts"),
  ];
  return candidates.filter((candidate) => existsSync(candidate));
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
      shell: IS_WIN, // npm on Windows is `npm.cmd`, which needs a shell
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} exited ${code}`)),
    );
  });
}

function portFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => probe.close(() => resolve(true)));
    probe.listen(port, "127.0.0.1");
  });
}

/** True for the JSON our host answers on `/identity`. */
export function isMuisIdentity(value) {
  return Boolean(value && typeof value === "object" && value.app === "muis");
}

/**
 * Ask whoever owns `port` whether it is muis. A busy port alone proves
 * nothing: an unrelated dev server must not be treated as a running muis.
 * Returns the identity object, or null when this is not our host.
 */
export async function probeMuis(port, { timeout = 1500, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/identity`, {
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) return null;
    const value = await response.json();
    return isMuisIdentity(value) ? value : null;
  } catch {
    return null;
  }
}

function parse(argv) {
  const options = { port: null, app: false, tab: false, native: false, passthrough: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port") options.port = Number(argv[++i]);
    else {
      if (argv[i] === "--app") options.app = true;
      if (argv[i] === "--tab") options.tab = true;
      if (argv[i] === "--native") options.native = true;
      if (argv[i] !== "--native" && argv[i] !== "--tab") options.passthrough.push(argv[i]);
    }
  }
  return options;
}

/**
 * Whether to try the native window before falling back. Windows defaults to
 * it because the browser tab is the only other option there; `--app` and
 * `--tab` opt out. Other platforms keep the tab default and use `--native`
 * explicitly.
 */
export function wantsNative(options, platform = process.platform) {
  if (options.native) return true;
  return platform === "win32" && !options.app && !options.tab;
}

/** Start the browser host in a child node process. */
/** The argv for the browser host child. */
export function serverArgs({ port, dist, passthrough = [], capture = false }) {
  return [
    HOST,
    "--port",
    String(port),
    "--root",
    dist,
    // The launcher owns the window in native mode; the server must not
    // also open a tab.
    ...(capture ? ["--no-open"] : []),
    ...passthrough,
  ];
}

/** Start the browser host in a child node process. */
function startServer({ port, dist, passthrough, capture }) {
  const args = serverArgs({ port, dist, passthrough, capture });
  const child = spawn(process.execPath, args, {
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  const forward = (signal) => () => child.kill(signal);
  process.on("SIGINT", forward("SIGINT"));
  process.on("SIGTERM", forward("SIGTERM"));
  return child;
}

/** Wait for the banner and return the tokenised URL. */
function serverUrl(child) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error("the server did not announce its URL")),
      20_000,
    );
    child.stdout.on("data", (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
      const match = output.match(/muis serve: (http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the server exited ${code}`));
    });
  });
}

/**
 * Open the native window and fall back to a browser app window if it fails.
 *
 * Only a window that actually loaded owns the host. Closing a broken WebView2
 * window during fallback must not terminate the backend the browser fallback
 * is about to use, so the kill is gated on `healthy`. Injected pieces keep
 * that rule testable without WebView2.
 */
export async function openNativeWithFallback(
  url,
  {
    child,
    openWindow = openNativeWindow,
    wait = waitForNativePage,
    fallback = (target) => openBrowser(target, { app: true }),
    warn = (message) => console.warn(message),
  } = {},
) {
  let healthy = false;
  let win = await openWindow(url, {
    onClose: () => {
      if (healthy) child?.kill();
    },
    onError: (error) => {
      warn(`muis: native window unavailable (${error.message})`);
    },
  });
  // The addon creates the webview on a later tick, so a WebView2 failure is
  // never thrown above. Treat a window that never starts loading as broken
  // and use the browser fallback instead of leaving a dead native window.
  if (win && !(await wait(win))) {
    warn("muis: native window did not load");
    try {
      win.close();
    } catch {
      // The window is already unusable; the fallback matters more.
    }
    win = null;
  }
  if (!win) {
    warn("muis: opening a Chromium/Edge app window instead");
    fallback(url);
    return null;
  }
  healthy = true;
  if (process.env.MUIS_LOG === "debug") {
    win.onPageLoad?.((event, pageUrl) => {
      console.log(`muis native: ${event} ${pageUrl}`);
    });
  }
  return win;
}

async function openNative(url, child) {
  return openNativeWithFallback(url, { child });
}

async function main() {
  const options = parse(process.argv.slice(2));
  let port = options.port ?? DEFAULT_PORT;
  const dist = resolveDist();
  const checkout = isCheckout();
  const noOpen = options.passthrough.includes("--no-open");

  // Prints the Codex `notify` entry for this install, so a global npm path
  // never has to be guessed. JSON string escaping is also valid TOML.
  if (options.passthrough.includes("--notify-command")) {
    console.log(JSON.stringify([process.execPath, HOST, "--muis-notify", "--body", "done"]));
    return;
  }

  if (options.passthrough.includes("-h") || options.passthrough.includes("--help")) {
    console.log(USAGE);
    return;
  }

  // A second double-click should reuse the running host, but only after
  // proving the listener is muis. A busy port owned by another app is not a
  // reason to attach (or skip starting our own server).
  if (port !== 0 && !(await portFree(port))) {
    const identity = await probeMuis(port);
    if (!identity) {
      console.warn(`muis: port ${port} is in use by another app; letting the OS pick one`);
      port = 0;
    } else {
      const url = `http://127.0.0.1:${port}/`;
      console.log(`muis is already running: ${url}`);
      if (!noOpen) {
        if (options.native) {
          const win = await openNative(url);
          // A broken native attempt leaves the addon's event pump running.
          // Once the fallback window is open, this process has nothing to do.
          if (!win) process.exit(0);
          win.onClose(() => process.exit(0));
        } else {
          // The running instance already owns the WebView2 profile, so a
          // second native window can fail with "Access is denied". An app
          // window gives it a second surface without creating another
          // webview; the host still owns every pty.
          openBrowser(url, { app: options.app || wantsNative(options) });
        }
      }
      return;
    }
  }

  if (checkout && !existsSync(path.join(HERE, "node_modules"))) {
    console.log("muis: installing host dependencies (once)");
    await run("npm", ["ci"], HERE);
  }

  if (checkout && !process.env.MUIS_UI_DIST && needsBuild({ dist, sources: uiSources() })) {
    if (!existsSync(path.join(UI, "node_modules"))) {
      console.log("muis: installing frontend dependencies (once)");
      await run("npm", ["ci"], UI);
    }
    console.log("muis: building the frontend bundle");
    await run("npm", ["run", "build"], UI);
  }

  const useNative = wantsNative(options) && !noOpen;
  const passthrough = useNative
    ? options.passthrough.filter((arg) => arg !== "--app")
    : options.passthrough;
  const child = startServer({ port, dist, passthrough, capture: useNative });
  let nativeWindow = null;
  child.on("exit", (code) => {
    nativeWindow?.close();
    process.exit(code ?? 0);
  });

  if (useNative) {
    let url;
    try {
      url = await serverUrl(child);
    } catch (error) {
      console.error(`muis: ${error.message}`);
      child.kill();
      return;
    }
    nativeWindow = await openNative(url, child);
    if (!nativeWindow) {
      // The app-window fallback keeps the server alive through this child.
      console.warn(`muis: open ${url} to keep using this instance`);
    }
  }
}

// Only run when executed, so the tests can import the helpers. npm installs
// the bin as a symlink, so compare real paths rather than resolved ones.
export function isMainModule(entry = process.argv[1], self = fileURLToPath(import.meta.url)) {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(self);
  } catch {
    return path.resolve(entry) === path.resolve(self);
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(`muis: ${error.message}`);
    process.exit(1);
  });
}
