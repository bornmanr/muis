#!/usr/bin/env node
/**
 * Assemble the publishable package: the built frontend and the opencode
 * plugin live outside `node-host` in the repo, but must sit next to the host
 * once installed from npm.
 *
 * Runs as `prepack`, so `npm pack` and `npm publish` produce the same layout
 * that `muis` expects at runtime.
 */

import { cp, copyFile, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(HERE, "..");
const DIST = path.join(REPO, "src-ui", "dist");
const PLUGIN = path.join(REPO, "crates", "muis-shell", "opencode-plugin");

export function payloadPaths(here = HERE, repo = REPO) {
  return {
    here,
    dist: path.join(repo, "src-ui", "dist"),
    plugin: path.join(repo, "crates", "muis-shell", "opencode-plugin"),
    readme: path.join(repo, "README.md"),
    license: path.join(repo, "LICENSE"),
    icon: path.join(repo, "src-ui", "src", "assets", "muis.png"),
  };
}

export async function assemble(here = HERE) {
  const paths = payloadPaths(here);
  if (!existsSync(path.join(paths.dist, "index.html"))) {
    throw new Error(`no frontend bundle in ${paths.dist}; build src-ui first`);
  }
  if (!existsSync(paths.plugin)) {
    throw new Error(`no opencode plugin in ${paths.plugin}`);
  }
  await rm(path.join(here, "dist"), { recursive: true, force: true });
  await cp(paths.dist, path.join(here, "dist"), { recursive: true });
  await rm(path.join(here, "opencode-plugin"), { recursive: true, force: true });
  await cp(paths.plugin, path.join(here, "opencode-plugin"), { recursive: true });
  await copyFile(paths.readme, path.join(here, "README.md"));
  await copyFile(paths.license, path.join(here, "LICENSE"));
  if (existsSync(paths.icon)) await copyFile(paths.icon, path.join(here, "muis.png"));
}

export async function clean(here = HERE) {
  for (const name of ["dist", "opencode-plugin", "README.md", "LICENSE", "muis.png"]) {
    await rm(path.join(here, name), { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] === "--clean" ? clean : assemble;
  mode().catch((error) => {
    console.error(`muis pack: ${error.message}`);
    process.exit(1);
  });
}
