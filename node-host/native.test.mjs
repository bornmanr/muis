import assert from "node:assert/strict";
import { test } from "node:test";

import {
  nativeWindowOptions,
  openNativeWindow,
  waitForNativePage,
  webviewDataFolder,
} from "./native.mjs";

function fakeNative(overrides = {}) {
  const calls = [];
  class FakeWindow {
    constructor(options) {
      calls.push({ type: "create", options });
    }
    onClose(handler) {
      calls.push({ type: "close", handler });
    }
    loadUrl(url) {
      calls.push({ type: "load", url });
    }
  }
  return {
    calls,
    module: {
      NativeWindow: FakeWindow,
      checkRuntime: () => ({ available: true, platform: "test" }),
      ...overrides,
    },
  };
}

test("native window options are stable and devtools stay off by default", () => {
  const options = nativeWindowOptions();
  assert.equal(options.title, "muis");
  assert.equal(options.width, 1200);
  assert.equal(options.height, 800);
  assert.equal(options.devtools, false);
});

test("opens the URL in the native window and registers close", async () => {
  const { calls, module } = fakeNative();
  let closed = false;
  const win = await openNativeWindow("http://127.0.0.1:7800/?t=abc", {
    load: async () => module,
    onClose: () => {
      closed = true;
    },
  });

  assert.ok(win);
  assert.equal(calls[0].type, "create");
  assert.equal(calls[0].options.title, "muis");
  assert.equal(calls[1].type, "close");
  assert.equal(calls[2].type, "load");
  assert.equal(calls[2].url, "http://127.0.0.1:7800/?t=abc");
  calls[1].handler();
  assert.equal(closed, true);
});

test("Windows keeps the WebView2 profile in the per-user state area", () => {
  const base = { platform: "win32", home: "C:\\Users\\me", env: {} };
  assert.equal(
    webviewDataFolder({ ...base, env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" } }),
    "C:\\Users\\me\\AppData\\Local\\muis\\webview2",
  );
  assert.equal(
    webviewDataFolder({ ...base, env: { MUIS_HOME: "D:\\muis" } }),
    "D:\\muis\\state\\webview2",
  );
  assert.equal(
    webviewDataFolder(base),
    "C:\\Users\\me\\.local\\share\\muis\\webview2",
  );
  assert.match(
    webviewDataFolder({ platform: "win32", portable: true, env: {}, home: "C:\\Users\\me" }),
    /data\\state\\webview2$/,
  );
});

test("other platforms keep the addon's default profile", () => {
  assert.equal(webviewDataFolder({ platform: "linux" }), null);
  assert.equal(webviewDataFolder({ platform: "darwin" }), null);
});

test("Windows points WebView2 at a writable profile before creating the window", async () => {
  const env = { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" };
  const made = [];
  const { calls, module } = fakeNative();
  const win = await openNativeWindow("http://127.0.0.1:7800/", {
    load: async () => module,
    platform: "win32",
    home: "C:\\Users\\me",
    env,
    mkdir: (dir, options) => made.push({ dir, options }),
  });

  assert.ok(win);
  assert.equal(env.WEBVIEW2_USER_DATA_FOLDER, "C:\\Users\\me\\AppData\\Local\\muis\\webview2");
  assert.deepEqual(made, [
    {
      dir: "C:\\Users\\me\\AppData\\Local\\muis\\webview2",
      options: { recursive: true },
    },
  ]);
  assert.equal(calls[0].type, "create");
});

test("falls back when the WebView2 profile cannot be created", async () => {
  let error;
  const win = await openNativeWindow("http://127.0.0.1:7800/", {
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
    mkdir: () => {
      throw new Error("Access is denied.");
    },
    onError: (e) => {
      error = e;
    },
  });
  assert.equal(win, null);
  assert.match(error.message, /Access is denied/);
});

test("waits for the native page until it starts loading", async () => {
  let handler;
  const win = {
    onPageLoad(callback) {
      handler = callback;
    },
  };
  const ready = waitForNativePage(win, { timeout: 1_000 });
  handler("started", "http://127.0.0.1:7800/");
  assert.equal(await ready, true);
});

test("reports a native window that never starts loading", async () => {
  const win = { onPageLoad() {} };
  assert.equal(await waitForNativePage(win, { timeout: 5 }), false);
});

test("a window without page-load events is treated as usable", async () => {
  assert.equal(await waitForNativePage({}, { timeout: 5 }), true);
});

test("falls back when the optional addon is not installed", async () => {
  let error;
  const win = await openNativeWindow("http://127.0.0.1:7800/", {
    load: async () => {
      throw new Error("MODULE_NOT_FOUND");
    },
    onError: (e) => {
      error = e;
    },
  });
  assert.equal(win, null);
  assert.match(error.message, /MODULE_NOT_FOUND/);
});

test("falls back when the system webview runtime is missing", async () => {
  let error;
  const { module } = fakeNative({
    checkRuntime: () => ({ available: false, platform: "windows" }),
  });
  const win = await openNativeWindow("http://127.0.0.1:7800/", {
    load: async () => module,
    onError: (e) => {
      error = e;
    },
  });
  assert.equal(win, null);
  assert.match(error.message, /runtime unavailable/);
});
