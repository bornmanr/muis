/**
 * Optional native window for the npm host.
 *
 * `@nativewindow/webview` is a Node N-API addon over wry/tao: WebView2 on
 * Windows, WebKit on Linux/macOS. It runs inside `node.exe` and starts no
 * second executable, which is what makes it usable on managed machines that
 * refuse compiled binaries.
 *
 * The dependency is optional. When it is missing, its platform package did
 * not install, or the system webview runtime is unavailable, the caller falls
 * back to the Chromium/Edge app window.
 */

import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");

const defaultLoad = () => import("@nativewindow/webview");

/** The package copy first, then the source tree's icon. */
export function iconPath() {
  const candidates = [
    path.join(HERE, "muis.png"),
    path.join(REPO, "data", "icons", "hicolor", "512x512", "apps", "muis.png"),
    path.join(REPO, "src-ui", "src", "assets", "muis.png"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

export function nativeWindowOptions() {
  const icon = iconPath();
  return {
    title: "muis",
    width: 1200,
    height: 800,
    minWidth: 640,
    minHeight: 400,
    devtools: process.env.MUIS_DEVTOOLS === "1",
    ...(icon ? { icon } : {}),
  };
}

/**
 * Where WebView2 should keep its profile.
 *
 * WebView2 defaults to `<exe>.WebView2` next to the executable. For the npm
 * package that executable is `node.exe`, which on a machine-wide Node install
 * lives under `Program Files` and is not writable, so creating the webview
 * fails with HRESULT 0x80070005 ("Access is denied"). Point it at the same
 * per-user state area the host already uses instead.
 */
export function webviewDataFolder({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  portable = false,
} = {}) {
  if (platform !== "win32") return null;
  const join = path.win32.join;
  if (env.MUIS_HOME) return join(env.MUIS_HOME, "state", "webview2");
  if (portable) return join(HERE, "data", "state", "webview2");
  if (env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "muis", "webview2");
  return join(home, ".local", "share", "muis", "webview2");
}

/**
 * Create a native window showing `url`. Returns the window, or null when the
 * optional addon cannot be used. `load` is injectable so the fallback rules
 * are testable without a display server.
 */
export async function openNativeWindow(
  url,
  {
    load = defaultLoad,
    onClose,
    onError,
    env = process.env,
    platform = process.platform,
    home = os.homedir(),
    mkdir = mkdirSync,
    portable = existsSync(path.join(HERE, "muis.portable")),
  } = {},
) {
  let native;
  const dataFolder = webviewDataFolder({ platform, env, home, portable });
  if (dataFolder) {
    try {
      mkdir(dataFolder, { recursive: true });
      env.WEBVIEW2_USER_DATA_FOLDER = dataFolder;
    } catch (error) {
      onError?.(error);
      return null;
    }
  }

  try {
    native = await load();
  } catch (error) {
    onError?.(error);
    return null;
  }

  try {
    const runtime = native.checkRuntime?.();
    if (runtime && runtime.available === false) {
      onError?.(new Error(`native webview runtime unavailable (${runtime.platform})`));
      return null;
    }
    const win = new native.NativeWindow(nativeWindowOptions());
    if (onClose) win.onClose(onClose);
    win.loadUrl(url);
    return win;
  } catch (error) {
    onError?.(error);
    return null;
  }
}

/**
 * Wait until the webview reports that it started loading a page.
 *
 * Window creation is queued and runs on the addon's next event-loop tick, so
 * a WebView2 failure (for example an unwritable user data folder) is not
 * thrown by the constructor. Without this check the launcher would treat the
 * broken window as success and never reach the browser fallback.
 */
export function waitForNativePage(win, { timeout = 10_000 } = {}) {
  if (typeof win?.onPageLoad !== "function") return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer;
    const finish = (loaded) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(loaded);
    };
    timer = setTimeout(() => finish(false), timeout);
    try {
      win.onPageLoad((event) => {
        if (event === "started" || event === "finished") finish(true);
      });
    } catch {
      finish(false);
    }
  });
}
