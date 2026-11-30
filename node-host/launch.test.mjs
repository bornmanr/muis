import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  isMainModule,
  isMuisIdentity,
  needsBuild,
  newestMtime,
  openNativeWithFallback,
  probeMuis,
  serverArgs,
  wantsNative,
} from "./launch.mjs";

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "muis-launch-"));
}

function write(file, body = "x", mtimeSeconds) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  if (mtimeSeconds !== undefined) fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
}

test("a missing bundle always needs a build", () => {
  const dir = tmpdir();
  const dist = path.join(dir, "dist");
  const src = path.join(dir, "src");
  fs.mkdirSync(src, { recursive: true });
  assert.equal(needsBuild({ dist, sources: [src] }), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a bundle newer than its sources is reused", () => {
  const dir = tmpdir();
  const dist = path.join(dir, "dist");
  const src = path.join(dir, "src");
  write(path.join(src, "main.ts"), "x", 1_000);
  write(path.join(dist, "index.html"), "x", 2_000);
  assert.equal(needsBuild({ dist, sources: [src] }), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a source edit older than the bundle is ignored, newer is not", () => {
  const dir = tmpdir();
  const dist = path.join(dir, "dist");
  const src = path.join(dir, "src");
  write(path.join(dist, "index.html"), "x", 2_000);
  write(path.join(src, "a.ts"), "x", 1_500);
  assert.equal(needsBuild({ dist, sources: [src] }), false);
  write(path.join(src, "nested", "b.ts"), "x", 3_000);
  assert.equal(needsBuild({ dist, sources: [src] }), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("newestMtime walks nested files and tolerates missing paths", () => {
  const dir = tmpdir();
  write(path.join(dir, "a", "b", "c.txt"), "x", 4_000);
  write(path.join(dir, "top.txt"), "x", 1_000);
  assert.equal(newestMtime(dir), 4_000_000);
  assert.equal(newestMtime(path.join(dir, "nope")), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the entry guard accepts the real path and rejects a different script", () => {
  assert.equal(isMainModule("/repo/node-host/launch.mjs", "/repo/node-host/launch.mjs"), true);
  assert.equal(isMainModule("/repo/node-host/launch.mjs", "/repo/node-host/other.mjs"), false);
  assert.equal(isMainModule(undefined, "/repo/node-host/launch.mjs"), false);
});

test("Windows defaults to the native window and --app/--tab opt out", () => {
  assert.equal(wantsNative({}, "win32"), true);
  assert.equal(wantsNative({ native: true }, "linux"), true);
  assert.equal(wantsNative({ app: true }, "win32"), false);
  assert.equal(wantsNative({ tab: true }, "win32"), false);
  assert.equal(wantsNative({}, "linux"), false);
});

test("only a real muis identity is reused on a busy port", async () => {
  assert.equal(isMuisIdentity({ app: "muis" }), true);
  assert.equal(isMuisIdentity({ app: "something-else" }), false);
  assert.equal(isMuisIdentity(null), false);
  const muis = await probeMuis(7800, {
    fetchImpl: async () => ({ ok: true, json: async () => ({ app: "muis", port: 7800 }) }),
  });
  assert.equal(muis.port, 7800);
  const other = await probeMuis(7800, {
    fetchImpl: async () => ({ ok: true, json: async () => ({ app: "vite" }) }),
  });
  assert.equal(other, null);
  const down = await probeMuis(7800, {
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  assert.equal(down, null);
});

test("a failed native window does not kill the host before the browser fallback", async () => {
  const created = [];
  const closed = [];
  const fallbacks = [];
  const result = await openNativeWithFallback("http://127.0.0.1:1/", {
    child: { kill: () => { throw new Error("host must stay up"); } },
    openWindow: async (_url, handlers) => {
      created.push(handlers);
      return {
        onPageLoad: () => {},
        onClose: handlers.onClose,
        close: () => { closed.push(true); handlers.onClose(); },
      };
    },
    wait: async () => false,
    fallback: (url) => fallbacks.push(url),
    warn: () => {},
  });
  assert.equal(result, null);
  assert.deepEqual(closed, [true]);
  assert.deepEqual(fallbacks, ["http://127.0.0.1:1/"]);
});

test("closing a healthy native window stops the host", async () => {
  let killed = 0;
  let closeHandler;
  const win = await openNativeWithFallback("http://127.0.0.1:1/", {
    child: { kill: () => { killed += 1; } },
    openWindow: async (_url, handlers) => {
      closeHandler = handlers.onClose;
      return { onPageLoad: () => {}, close: () => {} };
    },
    wait: async () => true,
    fallback: () => {},
    warn: () => {},
  });
  assert.ok(win);
  closeHandler();
  assert.equal(killed, 1);
});

test("native mode tells the server not to open its own window", () => {
  const native = serverArgs({ port: 7800, dist: "/d", capture: true });
  assert.ok(native.includes("--no-open"));
  const tab = serverArgs({ port: 7800, dist: "/d", capture: false });
  assert.equal(tab.includes("--no-open"), false);
});
