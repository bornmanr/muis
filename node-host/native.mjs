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

import { existsSync } from "node:fs";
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
 * Create a native window showing `url`. Returns the window, or null when the
 * optional addon cannot be used. `load` is injectable so the fallback rules
 * are testable without a display server.
 */
export async function openNativeWindow(url, { load = defaultLoad, onClose, onError } = {}) {
  let native;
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
