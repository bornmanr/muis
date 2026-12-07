import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { editNotify, editStandalone, ensureIntegration, setStandalone } from "./codex.mjs";

const HELPER = ["/usr/bin/muis-notify", "--body", "done"];

test("writes into an existing features table", () => {
  const before =
    'model = "gpt"\n\n[features]\nweb_search = true\n\n[mcp_servers.muis]\ncommand = "muis-mcp"\n';
  const { text, edit } = editStandalone(before, true);
  assert.equal(edit, "changed");
  assert.equal(
    text,
    'model = "gpt"\n\n[features]\n# muis: standalone Codex mode\ndaemon_auto_start = false\nweb_search = true\n\n[mcp_servers.muis]\ncommand = "muis-mcp"\n',
  );
  assert.deepEqual(editStandalone(text, true), { text, edit: "already-on" });
});

test("appends a features table when missing", () => {
  const { text, edit } = editStandalone('model = "gpt"\n', true);
  assert.equal(edit, "changed");
  assert.equal(
    text,
    'model = "gpt"\n\n[features]\n# muis: standalone Codex mode\ndaemon_auto_start = false\n',
  );
});

test("never overrides an explicit true", () => {
  const before = "[features]\ndaemon_auto_start = true\n";
  assert.deepEqual(editStandalone(before, true), { text: before, edit: "conflict" });
  const dotted = "features.daemon_auto_start = true\n";
  assert.deepEqual(editStandalone(dotted, true), { text: dotted, edit: "conflict" });
});

test("accepts an already disabled dotted key", () => {
  const before = "features.daemon_auto_start = false\n";
  assert.deepEqual(editStandalone(before, true), { text: before, edit: "already-on" });
});

test("disabling removes only the marked key", () => {
  const before =
    'model = "gpt"\n\n[features]\n# muis: standalone Codex mode\ndaemon_auto_start = false\nweb_search = true\n';
  const { text, edit } = editStandalone(before, false);
  assert.equal(edit, "changed");
  assert.equal(text, 'model = "gpt"\n\n[features]\nweb_search = true\n');
  assert.deepEqual(editStandalone(text, false), { text, edit: "already-off" });
});

test("disabling leaves a user's own key alone", () => {
  const before = "[features]\ndaemon_auto_start = false\n";
  assert.deepEqual(editStandalone(before, false), { text: before, edit: "already-off" });
});

test("preserves CRLF line endings", () => {
  const { text, edit } = editStandalone('model = "gpt"\r\n', true);
  assert.equal(edit, "changed");
  assert.ok(text.includes("\r\n[features]\r\n# muis: standalone Codex mode\r\n"));
  assert.ok(!text.replace(/\r\n/g, "").includes("\n"));
});

test("setStandalone creates and removes the key on disk", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "muis-codex-"));
  const file = path.join(home, "config.toml");
  const on = await setStandalone(home, true);
  assert.equal(on.edit, "changed");
  const text = await fs.readFile(file, "utf8");
  assert.match(text, /\[features\]\n# muis: standalone Codex mode\ndaemon_auto_start = false/);
  const off = await setStandalone(home, false);
  assert.equal(off.edit, "changed");
  assert.equal(await fs.readFile(file, "utf8"), "[features]\n");
  await fs.rm(home, { recursive: true, force: true });
});

test("notify is inserted at the root before the first table", () => {
  const before =
    '[tui]\nscreen_reader_detection_done = true\n\n[projects."/x"]\ntrust_level = "trusted"\n';
  const { text, edit } = editNotify(before, HELPER);
  assert.equal(edit, "changed");
  assert.equal(
    text,
    '# muis: codex notify hook\nnotify = ["/usr/bin/muis-notify","--body","done"]\n\n[tui]\nscreen_reader_detection_done = true\n\n[projects."/x"]\ntrust_level = "trusted"\n',
  );
  assert.deepEqual(editNotify(text, HELPER), { text, edit: "already" });
});

test("a foreign notify entry is never replaced", () => {
  const before = 'notify = ["/usr/bin/other"]\n';
  assert.deepEqual(editNotify(before, HELPER), { text: before, edit: "conflict" });
});

test("the marked notify entry is updated in place", () => {
  const before =
    '# muis: codex notify hook\nnotify = ["/old/muis-notify","--body","done"]\n\n[tui]\n';
  const { text, edit } = editNotify(before, HELPER);
  assert.equal(edit, "changed");
  assert.equal(
    text,
    '# muis: codex notify hook\nnotify = ["/usr/bin/muis-notify","--body","done"]\n\n[tui]\n',
  );
});

test("ensureIntegration writes notify and standalone together", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "muis-codex-int-"));
  const result = await ensureIntegration(home, HELPER);
  assert.equal(result.notifyEdit, "changed");
  assert.equal(result.standalone, "changed");
  const text = await fs.readFile(path.join(home, "config.toml"), "utf8");
  assert.match(text, /^# muis: codex notify hook\nnotify = /);
  assert.match(text, /\[features\]\n# muis: standalone Codex mode\ndaemon_auto_start = false/);
  const again = await ensureIntegration(home, HELPER);
  assert.equal(again.notifyEdit, "already");
  assert.equal(again.standalone, "already-on");
  await fs.rm(home, { recursive: true, force: true });
});

test("a missing codex home is left alone", async () => {
  const home = path.join(os.tmpdir(), `muis-no-codex-${process.pid}-${Date.now()}`);
  const result = await ensureIntegration(home, HELPER);
  assert.equal(result.standalone, "skipped");
  await assert.rejects(fs.stat(path.join(home, "config.toml")));
});
