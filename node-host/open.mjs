/**
 * Open the muis page without starting a new executable of our own.
 *
 * `--app` uses the Chromium/Edge already installed on the machine to create
 * a dedicated window: no tabs, no address bar, and no browser tab to close
 * by accident. When no Chromium-family browser is found, the default browser
 * is used instead.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * The Chromium-family executable that can host an app window, or null.
 * Injected `exists`/`env` keep this testable across platforms.
 */
export function browserAppCommand(
  platform = process.platform,
  env = process.env,
  exists = existsSync,
) {
  if (platform === "win32") {
    const roots = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
    const apps = [
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["Google", "Chrome", "Application", "chrome.exe"],
    ];
    for (const root of roots) {
      for (const app of apps) {
        const full = [root.replace(/[\\/]+$/, ""), ...app].join("\\");
        if (exists(full)) return full;
      }
    }
    return null;
  }

  if (platform === "darwin") {
    for (const app of ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]) {
      const full = `/Applications/${app}.app/Contents/MacOS/${app}`;
      if (exists(full)) return full;
    }
    return null;
  }

  // Accept both separators: a Windows test can carry synthetic POSIX dirs,
  // and path.join would rewrite them with backslashes on that host.
  const dirs = String(env.PATH ?? "").split(/[;:]/).filter(Boolean);
  for (const name of [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "brave-browser",
  ]) {
    for (const dir of dirs) {
      const sep = dir.includes("\\") ? "\\" : "/";
      const full = `${dir.replace(/[\\/]+$/, "")}${sep}${name}`;
      if (exists(full)) return full;
    }
  }
  return null;
}

/**
 * Open `url`, optionally as an app window. Returns true when the app window
 * path was used and false for a normal browser tab.
 */
export function openBrowser(
  url,
  {
    app = false,
    platform = process.platform,
    env = process.env,
    exists = existsSync,
    launch = spawn,
  } = {},
) {
  let command = null;
  let args = [];
  let usedApp = false;

  if (app) {
    const exe = browserAppCommand(platform, env, exists);
    if (exe) {
      command = exe;
      args = [`--app=${url}`, "--new-window"];
      usedApp = true;
    }
  }

  if (!command) {
    if (platform === "win32") {
      command = "cmd";
      args = ["/c", "start", "", url];
    } else if (platform === "darwin") {
      command = "open";
      args = [url];
    } else {
      command = "xdg-open";
      args = [url];
    }
  }

  const child = launch(command, args, { windowsHide: true, detached: true, stdio: "ignore" });
  child?.unref?.();
  return usedApp;
}
