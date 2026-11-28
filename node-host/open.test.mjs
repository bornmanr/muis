import assert from "node:assert/strict";
import { test } from "node:test";

import { browserAppCommand, openBrowser } from "./open.mjs";

function launchRecorder() {
  const calls = [];
  const launch = (command, args, options) => {
    calls.push({ command, args, options });
    return { unref() {} };
  };
  return { calls, launch };
}

test("Windows finds Edge before Chrome and honours the install root", () => {
  const env = {
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
  };
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

  assert.equal(
    browserAppCommand("win32", env, (file) => file === edge || file === chrome),
    edge,
  );
  assert.equal(browserAppCommand("win32", env, (file) => file === chrome), chrome);
  assert.equal(browserAppCommand("win32", env, () => false), null);
});

test("Linux accepts the first Chromium-family binary on PATH", () => {
  const env = { PATH: ["/usr/bin", "/snap/bin"].join(":") };
  assert.equal(
    browserAppCommand("linux", env, (file) => file === "/snap/bin/chromium"),
    "/snap/bin/chromium",
  );
  assert.equal(browserAppCommand("linux", { PATH: "/usr/bin" }, () => false), null);
});

test("app mode launches the installed browser with --app and no tab", () => {
  const env = { PATH: "/usr/bin" };
  const exists = (file) => file === "/usr/bin/google-chrome";
  const { calls, launch } = launchRecorder();

  const usedApp = openBrowser("http://127.0.0.1:7800/", {
    app: true,
    platform: "linux",
    env,
    exists,
    launch,
  });

  assert.equal(usedApp, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/usr/bin/google-chrome");
  assert.deepEqual(calls[0].args, ["--app=http://127.0.0.1:7800/", "--new-window"]);
  assert.equal(calls[0].options.detached, true);
});

test("app mode falls back to a normal tab when no Chromium browser exists", () => {
  const { calls, launch } = launchRecorder();
  const usedApp = openBrowser("http://127.0.0.1:7800/", {
    app: true,
    platform: "win32",
    env: {},
    exists: () => false,
    launch,
  });

  assert.equal(usedApp, false);
  assert.equal(calls[0].command, "cmd");
  assert.deepEqual(calls[0].args, ["/c", "start", "", "http://127.0.0.1:7800/"]);
});

test("without --app the OS default opener is used", () => {
  const { calls, launch } = launchRecorder();
  const usedApp = openBrowser("http://127.0.0.1:7800/", {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    exists: () => true,
    launch,
  });

  assert.equal(usedApp, false);
  assert.equal(calls[0].command, "xdg-open");
});
