import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Whether a `files` allowlist entry publishes `relative` (POSIX separators). */
export function publishes(files, relative) {
  return files.some((entry) => {
    const normalized = entry.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
    if (!normalized) return false;
    if (normalized === relative) return true;
    // A directory entry publishes everything below it.
    return !path.posix.extname(normalized) && relative.startsWith(`${normalized}/`);
  });
}

/** Resolve every relative import/export specifier in one module. */
function relativeImports(file) {
  const source = fs.readFileSync(file, "utf8");
  return [...source.matchAll(/(?:from|import|export)\s*(?:\(?\s*)["'](\.[^"']+)["']/g)].map(
    (match) => path.resolve(path.dirname(file), match[1]),
  );
}

/**
 * The runtime modules reachable from the package entry point that are not
 * covered by the `files` allowlist. A published package only carries the
 * allowlist, so an import that is not published fails at startup with
 * `ERR_MODULE_NOT_FOUND` after install.
 */
export function unpublishedModules(packageDir = HERE) {
  const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  const bins = Object.values(pkg.bin ?? {});
  // `launch.mjs` spawns `muis-server.mjs` as a child process, so imports alone
  // do not reach every runtime module. Treat every top-level module that is
  // not a test as an entry point too.
  const modules = fs
    .readdirSync(packageDir)
    .filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"));
  const entries = [...bins, ...modules];

  const seen = new Set();
  const missing = [];
  const queue = entries.map((entry) => path.resolve(packageDir, entry));
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file) || !fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    seen.add(file);
    const relative = path.relative(packageDir, file).split(path.sep).join("/");
    if (!publishes(files, relative)) missing.push(relative);
    queue.push(...relativeImports(file));
  }
  return missing;
}

test("every runtime module is published", () => {
  assert.deepEqual(
    unpublishedModules(),
    [],
    "add the missing module(s) to the `files` allowlist in node-host/package.json",
  );
});

test("a directory entry publishes the modules below it", () => {
  assert.equal(publishes(["dist"], "dist/assets/index.js"), true);
  assert.equal(publishes(["codex.mjs"], "codex.mjs"), true);
  assert.equal(publishes(["muis-server.mjs"], "codex.mjs"), false);
});
