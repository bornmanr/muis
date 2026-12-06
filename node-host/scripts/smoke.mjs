#!/usr/bin/env node
/**
 * Install a packed tarball into a throwaway prefix and start it the way a user
 * does after `npm install -g @veldmuis/muis`. Unit tests import the modules
 * from the checkout, so only this proves the published file set is complete:
 * a missing runtime module fails at startup with `ERR_MODULE_NOT_FOUND`.
 *
 *   node scripts/smoke.mjs <tarball>
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TIMEOUT_MS = 120_000;

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited with ${code}`));
    });
  });
}

/** The installed `muis` command inside a prefix. */
export function binPath(prefix, platform = process.platform) {
  const bin = path.join(prefix, "node_modules", ".bin", platform === "win32" ? "muis.cmd" : "muis");
  return bin;
}

/** Start the packaged host and resolve once it announces a URL. */
export function startHost(bin, { timeout = TIMEOUT_MS } = {}) {
  const child = spawn(bin, ["--no-open", "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
  const output = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`host did not announce a URL within ${timeout} ms\n${output.join("")}`));
    }, timeout);
    const onData = (chunk) => {
      output.push(chunk.toString());
      const match = output.join("").match(/muis serve: (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve({ child, url: match[1], output: () => output.join("") });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const onExit = (code) => {
      clearTimeout(timer);
      reject(new Error(`host exited with ${code} before serving\n${output.join("")}`));
    };
    child.on("exit", onExit);
  });
}

export async function stopHost(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}

async function main() {
  const tarball = path.resolve(process.argv[2] ?? "");
  if (!process.argv[2]) throw new Error("usage: node scripts/smoke.mjs <tarball>");
  const prefix = mkdtempSync(path.join(tmpdir(), "muis-smoke-"));
  // npm 12 blocks dependency install scripts unless the root project allows
  // them; node-pty builds its native addon there. This mirrors the package's
  // own allowScripts entry.
  writeFileSync(
    path.join(prefix, "package.json"),
    `${JSON.stringify({ private: true, allowScripts: { "node-pty": true } }, null, 2)}\n`,
  );
  let host;
  try {
    console.log(`muis smoke: installing ${tarball}`);
    await run("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", tarball]);
    host = await startHost(binPath(prefix));
    const response = await fetch(`${host.url}/identity`);
    const identity = await response.json();
    if (identity.app !== "muis") throw new Error(`wrong identity: ${JSON.stringify(identity)}`);
    console.log(`muis smoke: started ${host.url} and answered /identity`);
  } finally {
    if (host) await stopHost(host.child);
    rmSync(prefix, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`muis smoke: ${error.message}`);
    process.exit(1);
  });
}
