import assert from "node:assert/strict";
import { test } from "node:test";

import { nativeWindowOptions, openNativeWindow } from "./native.mjs";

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
