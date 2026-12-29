// Build the browser extension the end-to-end suite runs with, at the one pinned commit,
// and print the folder of the build. CI and a developer's computer use the same build:
// a newer or older one that happens to be on the computer fails tests for reasons that
// have nothing to do with this repository. Already built: only prints.
//
//   node scripts/e2e-extension.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pin = JSON.parse(
  readFileSync(new URL("../packages/mock-site/e2e/extension.json", import.meta.url), "utf8"),
);

/** Where the pinned build lives. Outside the repository, one folder per commit. */
export function pinnedExtensionDir() {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cache, "rainforest-e2e", `extension-${pin.commit}`);
}

export function buildPinnedExtension() {
  const dir = pinnedExtensionDir();
  if (existsSync(join(dir, "dist", "manifest.json"))) return join(dir, "dist");
  // Build next to the final place and move it there at the end, so that an interrupted
  // build is never taken for a finished one.
  const work = `${dir}.${process.pid}`;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const run = (file, args) =>
    execFileSync(file, args, { cwd: work, stdio: ["ignore", "ignore", "inherit"] });
  try {
    run("git", ["init", "-q"]);
    run("git", ["fetch", "-q", "--depth", "1", `https://github.com/${pin.repo}.git`, pin.commit]);
    run("git", ["checkout", "-q", "FETCH_HEAD"]);
    run("npm", ["ci"]);
    run("bash", ["scripts/build.sh"]);
    if (!existsSync(join(work, "dist", "manifest.json")))
      throw new Error("the extension build left no dist/manifest.json");
    rmSync(dir, { recursive: true, force: true });
    renameSync(work, dir);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return join(dir, "dist");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(buildPinnedExtension());
