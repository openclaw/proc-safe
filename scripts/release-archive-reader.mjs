import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const { path, cache, integrity, npmCli } = workerData;
// npm publish uses its bundled pacote to prepare a tarball's manifest.
const npm = createRequire(npmCli);
const pacote = npm("pacote");
const tar = createRequire(npm.resolve("pacote"))("tar");

// npm strips the first path component when it unpacks. Inspect the effective
// PAX paths as well, so the archive cannot select its manifest by entry order.
function isRootManifest(name) {
  const parts = name.split("/");
  parts.shift();
  let relative = parts.join("/");
  // tar removes leading slashes individually (except the device prefix) and
  // repeatedly removes Windows roots, including drive-relative prefixes.
  for (let root = win32.parse(relative).root; root; root = win32.parse(relative).root) {
    relative = relative.slice(relative.startsWith("/") && !relative.startsWith("//?/") ? 1 : root.length);
  }
  if (relative.split(/[\\/\\\\]/).includes("..")) return false;
  return /^\/package\.json$/iu.test(posix.resolve("/", relative).replace(/[ .]+$/, ""));
}

let manifests = 0;
let canonical = true;
await tar.t({
  file: path, strict: true,
  filter(name, entry) {
    // On Windows ReadEntry normalizes backslashes. Preserve a raw header
    // spelling when it matches the effective (possibly PAX-overridden) name.
    const raw = entry.header.path.replaceAll("\\", "/") === name ? entry.header.path : name;
    if (isRootManifest(raw) || isRootManifest(raw.replaceAll("\\", "/"))) {
      manifests++;
      canonical &&= raw === "package/package.json" && ["File", "OldFile"].includes(entry.type);
    }
    return false;
  },
});
if (manifests !== 1 || !canonical) throw new Error("archive must contain exactly one canonical package manifest");
const { name, version } = await pacote.manifest(path, {
  cache, integrity, fullMetadata: true, fullReadJson: true, ignoreScripts: true, offline: true,
});
parentPort.postMessage({ name, version });
