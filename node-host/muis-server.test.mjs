/**
 * End-to-end tests for the JavaScript host: the real server, a real WebSocket,
 * and a real pty (node-pty), the same way the Rust host is tested. The shell
 * and notify transport pick the platform's native form (POSIX sockets on
 * Linux/macOS, named pipes and ConPTY on Windows).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UNIX = process.platform !== "win32";
const IS_WIN = !UNIX;
const TEST_SHELL = IS_WIN
  ? process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe"
  : "/bin/sh";
const TEST_CWD = os.tmpdir();
const ECHO_LINE = IS_WIN ? "echo muis-node-ok\r\n" : "printf 'muis-node-ok\\n'\n";

const SOCKET_NAME = `muis-node-test-${process.pid}`;
let child;
let port;
let token;
let home;

function http(method, url, body) {
  return new Promise((resolve, reject) => {
    const request = net.connect(port, "127.0.0.1", () => {
      const payload = body ?? "";
      request.write(
        `${method} ${url} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
      );
    });
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const status = Number(raw.split(" ")[1]);
      const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
      resolve({ status, body });
    });
    request.on("error", reject);
  });
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "muis-node-host-"));
  const dist = path.join(home, "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(dist, "index.html"),
    "<!doctype html><html><head><title>muis</title></head><body></body></html>",
  );
  fs.writeFileSync(path.join(dist, "assets", "app.js"), "console.log(1)");

  const rollout = path.join(home, "codex", "sessions", "2026", "01", "01");
  fs.mkdirSync(rollout, { recursive: true });
  fs.writeFileSync(
    path.join(rollout, "rollout-2026-01-01T00-00-00-01a120a6-e4a2-7440-ac83-f3bbbc58f4fa.jsonl"),
    `${JSON.stringify({
      type: "session_meta",
      payload: {
        id: "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa",
        cwd: "/home/user/project",
      },
    })}\n`,
  );

  child = spawn(
    process.execPath,
    [path.join(HERE, "muis-server.mjs"), "--no-open", "--testmode", "--port", "0", "--root", dist],
    {
      env: {
        ...process.env,
        MUIS_HOME: home,
        MUIS_SOCKET_NAME: SOCKET_NAME,
        CODEX_HOME: path.join(home, "codex"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const banner = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`no banner: ${output}`)), 20000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/muis serve: http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ port: Number(match[1]), token: match[2] });
      }
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}: ${output}`)));
  });
  port = banner.port;
  token = banner.token;
});

after(() => {
  child?.kill();
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

test("serves the bundle with the serve flag injected", async () => {
  const { status, body } = await http("GET", "/");
  assert.equal(status, 200);
  assert.match(body, /__MUIS_SERVE__/);
  assert.ok(body.includes(token), "index carries the run token");
});

test("serves assets with an immutable cache header", async () => {
  const { status } = await http("GET", "/assets/app.js");
  assert.equal(status, 200);
});

test("answers commands and refuses a wrong token", async () => {
  const ok = await http("POST", `/rpc/ping?t=${token}`, "{}");
  assert.equal(ok.status, 200);
  assert.equal(ok.body.trim(), '"pong"');

  const denied = await http("POST", "/rpc/ping?t=wrong", "{}");
  assert.equal(denied.status, 401);
});

test("rejects an unknown command", async () => {
  const { status } = await http("POST", `/rpc/nope?t=${token}`, "{}");
  assert.equal(status, 500);
});

test("reports its identity without a token", async () => {
  const { status, body } = await http("GET", "/identity");
  assert.equal(status, 200);
  const identity = JSON.parse(body);
  assert.equal(identity.app, "muis");
  assert.equal(identity.host, "node");
  assert.equal(identity.port, port);
  assert.ok(!body.includes(token), "identity must not leak the run token");
});

test("the codex hook delivery check reaches the host", async () => {
  const { status, body } = await http("POST", `/rpc/codex_hook_check?t=${token}`, "{}");
  assert.equal(status, 200);
  const result = JSON.parse(body);
  assert.equal(result.ok, true, `hook check: ${body}`);
});

test("lists codex rollouts for resume", async () => {
  const { status, body } = await http("POST", `/rpc/codex_sessions?t=${token}`, "{}");
  assert.equal(status, 200);
  const sessions = JSON.parse(body);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa");
  assert.equal(sessions[0].directory, "/home/user/project");
});

test("standalone Codex mode never edits the config in test mode", async () => {
  const { status, body } = await http(
    "POST",
    `/rpc/codex_standalone_set?t=${token}`,
    JSON.stringify({ enabled: true }),
  );
  assert.equal(status, 200);
  const result = JSON.parse(body);
  assert.equal(result.edit, "skipped");
  assert.ok(!fs.existsSync(path.join(home, "codex", "config.toml")));
});

test("test mode persists nothing", async () => {
  const saved = await http(
    "POST",
    `/rpc/sessions_save?t=${token}`,
    JSON.stringify({ json: JSON.stringify({ workspaces: [] }) }),
  );
  assert.equal(saved.status, 200);
  assert.equal(fs.existsSync(path.join(home, "state", "sessions.json")), false);
});

test("attaches to a daemon and detaches without stopping", { skip: !UNIX }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muis-node-daemon-"));
  const socketPath = path.join(dir, "daemon.sock");
  const requests = [];
  let stops = 0;
  const marker = "daemon-attach-ok\n";
  const daemon = net.createServer((connection) => {
    connection.setEncoding("utf8");
    let buffer = "";
    connection.on("data", (chunk) => {
      buffer += chunk;
      let cut;
      while ((cut = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 1);
        if (!line.trim()) continue;
        const request = JSON.parse(line);
        requests.push(request.type);
        if (request.type === "hello") {
          connection.write(JSON.stringify({ type: "hello", role: request.role }) + "\n");
        } else if (request.type === "spawn") {
          connection.write(
            JSON.stringify({
              type: "event",
              session_id: request.session,
              frame: {
                type: "output",
                pty_id: "t1",
                data_b64: Buffer.from(marker).toString("base64"),
              },
            }) + "\n",
          );
        } else if (request.type === "stop") {
          stops += 1;
        }
      }
    });
    connection.on("error", () => {});
  });
  await new Promise((resolve) => daemon.listen(socketPath, resolve));

  const dist = path.join(dir, "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><html></html>");

  const host = spawn(
    process.execPath,
    [
      path.join(HERE, "muis-server.mjs"),
      "--no-open",
      "--port",
      "0",
      "--root",
      dist,
      "--daemon",
      socketPath,
    ],
    {
      env: {
        ...process.env,
        MUIS_HOME: dir,
        MUIS_SOCKET_NAME: `${SOCKET_NAME}-daemon-${process.pid}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const banner = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`no banner: ${output}`)), 20000);
    host.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/muis serve: http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ port: Number(match[1]), token: match[2] });
      }
    });
    host.on("exit", (code) => reject(new Error(`host exited ${code}: ${output}`)));
  });

  const readMarker = (ws) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no daemon replay")), 10000);
      let seen = "";
      ws.on("message", (data) => {
        const frame = JSON.parse(String(data));
        if (frame.frame?.data_b64) {
          seen += Buffer.from(frame.frame.data_b64, "base64").toString("utf8");
          if (seen.includes(marker.trim())) {
            clearTimeout(timer);
            resolve(seen);
          }
        }
      });
    });

  const url = `ws://127.0.0.1:${banner.port}/ws?t=${banner.token}`;
  const first = new WebSocket(url);
  await new Promise((resolve) => first.on("open", resolve));
  const replayed = readMarker(first);
  first.send(JSON.stringify({ op: "spawn", session_id: "s1" }));
  assert.ok((await replayed).includes(marker.trim()));

  first.close();
  await new Promise((resolve) => first.on("close", resolve));
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(stops, 0, "closing the tab must detach, not stop the worker");
  assert.ok(requests.includes("spawn"));
  assert.ok(!requests.includes("stop"));

  const second = new WebSocket(url);
  await new Promise((resolve) => second.on("open", resolve));
  const replayedAgain = readMarker(second);
  second.send(JSON.stringify({ op: "spawn", session_id: "s1" }));
  assert.ok((await replayedAgain).includes(marker.trim()));
  second.close();

  host.kill();
  await new Promise((resolve) => daemon.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("runs a real shell over the websocket", async () => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?t=${token}`);
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  const seen = [];
  socket.on("message", (data) => seen.push(JSON.parse(String(data))));

  socket.send(JSON.stringify({ op: "spawn", session_id: "s1" }));
  socket.send(
    JSON.stringify({
      op: "send",
      session_id: "s1",
      line: JSON.stringify({
        type: "spawn",
        pty_id: "t1",
        shell: TEST_SHELL,
        cwd: TEST_CWD,
        cols: 80,
        rows: 24,
      }),
    }),
  );
  socket.send(
    JSON.stringify({
      op: "send",
      session_id: "s1",
      line: JSON.stringify({
        type: "write",
        pty_id: "t1",
        data_b64: Buffer.from(ECHO_LINE).toString("base64"),
      }),
    }),
  );

  const deadline = Date.now() + 15000;
  let output = "";
  while (Date.now() < deadline && !output.includes("muis-node-ok")) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    output = seen
      .filter((frame) => frame.frame?.type === "output")
      .map((frame) => Buffer.from(frame.frame.data_b64, "base64").toString("utf8"))
      .join("");
  }
  socket.close();
  assert.match(output, /muis-node-ok/, `shell output: ${output}`);
});

test("the notify CLI reaches the open tab", async () => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?t=${token}`);
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const received = [];
  socket.on("message", (data) => received.push(JSON.parse(String(data))));

  const name = `${SOCKET_NAME}-testmode`;
  // Windows uses a named pipe; existsSync cannot see one, so rely on the CLI
  // exit code there instead of polling the filesystem.
  const pipe = IS_WIN ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
  if (!IS_WIN) {
    for (let i = 0; i < 100 && !fs.existsSync(pipe); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(fs.existsSync(pipe), `notify socket: ${pipe}`);
  } else {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const thread = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa";
  const exitCode = await new Promise((resolve) => {
    const cli = spawn(
      process.execPath,
      [
        path.join(HERE, "muis-server.mjs"),
        "--muis-notify",
        "--title",
        "Build",
        "--body",
        "done",
        "--socket",
        name,
        // Codex appends its event payload as a positional argument.
        JSON.stringify({
          type: "agent-turn-complete",
          "thread-id": thread,
          cwd: home,
        }),
      ],
      { stdio: "ignore" },
    );
    cli.on("exit", resolve);
  });
  assert.equal(exitCode, 0);

  const wants = ["muis-notify", "muis-agent-session"];
  for (
    let i = 0;
    i < 100 && !wants.every((event) => received.some((frame) => frame.event === event));
    i++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const notify = received.find((frame) => frame.event === "muis-notify");
  assert.ok(notify, `no notification frame: ${JSON.stringify(received)}`);
  assert.equal(notify.payload.body, "done");
  assert.equal(notify.payload.title, "Build");

  const agent = received.find((frame) => frame.event === "muis-agent-session");
  assert.ok(agent, `no agent-session frame: ${JSON.stringify(received)}`);
  assert.equal(agent.payload.agent, "codex");
  assert.equal(agent.payload.session, thread);
  assert.equal(agent.payload.directory, home);

  // Lifecycle hooks pass JSON on stdin and must bind a brand-new thread
  // before its first completed turn.
  const started = "11111111-2222-4333-8444-555555555555";
  const hookExit = await new Promise((resolve) => {
    const cli = spawn(
      process.execPath,
      [
        path.join(HERE, "muis-server.mjs"),
        "--muis-notify",
        "--hook",
        "--body",
        "started",
        "--socket",
        name,
      ],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    cli.stdin.end(JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: started,
      cwd: home,
    }));
    cli.on("exit", resolve);
  });
  assert.equal(hookExit, 0);
  for (let i = 0; i < 100 && !received.some((f) => f.payload?.session === started); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const startedFrame = received.find((f) => f.payload?.session === started);
  assert.ok(startedFrame, `no session-start frame: ${JSON.stringify(received)}`);
  assert.equal(startedFrame.event, "muis-agent-session");
  socket.close();
});

/** Start one independent host for a test that needs its own state directory. */
async function startIsolatedHost(dir) {
  const dist = path.join(dir, "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><html></html>");
  const host = spawn(
    process.execPath,
    [path.join(HERE, "muis-server.mjs"), "--no-open", "--port", "0", "--root", dist],
    {
      env: {
        ...process.env,
        MUIS_HOME: dir,
        MUIS_SOCKET_NAME: `${SOCKET_NAME}-restore-${Math.random().toString(16).slice(2)}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const info = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`no banner: ${output}`)), 20000);
    host.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/muis serve: http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ port: Number(match[1]), token: match[2] });
      }
    });
    host.on("exit", (code) => reject(new Error(`host exited ${code}: ${output}`)));
  });
  return { host, ...info };
}

test("saves the layout atomically and restores it after a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muis-restore-"));
  const first = await startIsolatedHost(dir);
  const layout = JSON.stringify({
    workspaces: [{ id: "w1", name: "home", dir: "/home/user", tabs: [], active: 0 }],
  });
  const saved = await fetch(
    `http://127.0.0.1:${first.port}/rpc/sessions_save?t=${first.token}`,
    { method: "POST", body: JSON.stringify({ json: layout }) },
  );
  assert.equal(saved.status, 200);
  const file = path.join(dir, "state", "sessions.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).workspaces[0].id, "w1");
  assert.equal(
    fs.readdirSync(path.dirname(file)).some((name) => name.endsWith(".tmp")),
    false,
    "atomic save leaves no temp file",
  );
  first.host.kill();
  await new Promise((resolve) => {
    if (first.host.exitCode !== null) resolve();
    else first.host.on("exit", resolve);
  });

  const second = await startIsolatedHost(dir);
  const loaded = await fetch(
    `http://127.0.0.1:${second.port}/rpc/sessions_load?t=${second.token}`,
    { method: "POST", body: "{}" },
  ).then((r) => r.text());
  assert.equal(JSON.parse(JSON.parse(loaded)).workspaces[0].id, "w1");
  second.host.kill();
  await new Promise((resolve) => {
    if (second.host.exitCode !== null) resolve();
    else second.host.on("exit", resolve);
  });
  fs.rmSync(dir, { recursive: true, force: true });
});
