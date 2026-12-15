import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

function selectedNode() {
  return process.versions.bun
    ? execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim()
    : process.execPath;
}

export function resolveNpmCli(node = selectedNode()) {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  if (process.platform !== "win32") {
    try {
      // Some Node installations keep only an npm symlink beside the selected node.
      candidates.push(realpathSync(join(dirname(node), "npm")));
    } catch {
      // A Node distribution can omit the sibling executable.
    }
    try {
      candidates.push(realpathSync(execFileSync("which", ["npm"], { encoding: "utf8" }).trim()));
    } catch {
      // The standard bundled paths remain valid on supported non-Windows Node installations.
    }
  }
  for (const candidate of candidates) {
    if (!candidate || basename(candidate) !== "npm-cli.js") continue;
    try {
      // The archive reader resolves npm's bundled dependencies from this file.
      const path = realpathSync.native(candidate);
      if (statSync(path).isFile()) return path;
    } catch {
      // An unavailable candidate does not preclude a bundled npm CLI.
    }
  }
  throw new Error("could not resolve npm-cli.js from the current Node installation");
}

export function runNpm(args, options = {}) {
  const node = selectedNode();
  return execFileSync(node, [resolveNpmCli(node), ...args], options);
}
