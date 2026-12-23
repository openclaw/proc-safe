import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { checkThirdPartyNotices } from "./check-third-party-notices.mjs";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { nativeTargets, hostNativeTarget, nativePackageDirectory } from "./native-targets.mjs";
import { resolveNpmCli } from "./npm-cli.mjs";
import { normalizePackResult } from "./npm-pack-result.mjs";
import { startConsumerRegistry } from "./consumer-registry.mjs";
import { verifyWindowsRuntime } from "./windows-runtime.mjs";

const run = promisify(execFile);
const npm = resolveNpmCli();
const output = resolve("release-artifacts");
mkdirSync(output, { recursive: true });
const thirdPartyNotices = checkThirdPartyNotices();
const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const license = readFileSync(new URL("../LICENSE", import.meta.url));
const host = hostNativeTarget();
const translated = process.platform === "darwin" && process.arch === "x64" &&
  execFileSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"], { encoding: "utf8" }).trim() === "1";
assert.ok(host, "host must be a supported release target");
const targets = process.argv.includes("--allow-host-only") ? [host] : nativeTargets;
const manifest = [];
const artifacts = [];
const managers = process.argv.includes("--npm-only") ? ["npm"] : ["npm", "pnpm"];
for (const target of targets) {
  // Keep a rejected bundle diagnostic bounded; a full Buffer diff is expensive.
  assert.ok(readFileSync(new URL("THIRD_PARTY_NOTICES", nativePackageDirectory(target))).equals(thirdPartyNotices), `native package must include THIRD_PARTY_NOTICES: ${target.label}`);
  assert.deepEqual(readFileSync(new URL("LICENSE", nativePackageDirectory(target))), license, `native package must include the project LICENSE: ${target.label}`);
}
async function pack(directory) {
  const pkg = JSON.parse(readFileSync(new URL("package.json", directory), "utf8"));
  const result = JSON.parse(execFileSync(process.execPath, [npm, "pack", "--ignore-scripts", "--json", "--pack-destination", output], { cwd: directory, encoding: "utf8" }));
  const { filename, integrity, size, files } = normalizePackResult(result, pkg.name, pkg.version);
  assert.ok(files.some(file => file.path === "LICENSE"), `packed license is missing: ${pkg.name}`);
  assert.ok(files.some(file => file.path === "THIRD_PARTY_NOTICES"), `packed notices are missing: ${pkg.name}`);
  const npmRequire = createRequire(npm);
  const tar = createRequire(npmRequire.resolve("pacote"))("tar");
  let noticeChunks;
  await tar.t({
    file: join(output, filename), strict: true,
    filter: name => name === "package/THIRD_PARTY_NOTICES",
    onentry(entry) {
      assert.equal(noticeChunks, undefined, "duplicate packed notices");
      noticeChunks = [];
      entry.on("data", chunk => noticeChunks.push(chunk));
    },
  });
  assert.ok(Buffer.concat(noticeChunks ?? []).equals(thirdPartyNotices), `packed notices differ: ${pkg.name}`);
  const entry = { name: pkg.name, version: pkg.version, filename, integrity, size };
  assert.ok(entry.integrity && entry.size > 0);
  manifest.push(entry);
  artifacts.push({ pkg, tarball: join(output, entry.filename), integrity: entry.integrity });
}
for (const target of targets) {
  const directory = nativePackageDirectory(target);
  const path = new URL("proc-safe-native.node", directory);
  assert.ok(existsSync(path), `missing binary ${target.label}`);
  const binary = readFileSync(path);
  if (target.os === "win32") verifyWindowsRuntime(binary, target.cpu);
  assert.ok(!binary.includes("failNextWindowsJobAssignment"), `fault injection is forbidden in published artifacts: ${target.label}`);
  assert.ok(!binary.includes("openWindowsPinWithoutDebug"), `test impersonation is forbidden in published artifacts: ${target.label}`);
  assert.ok(!binary.includes("interceptNextWindowsJobInput"), `test interception is forbidden in published artifacts: ${target.label}`);
  if (target.os === "linux") {
    const launcher = new URL("proc-safe-filesystem-launch", directory);
    assert.ok(existsSync(launcher), `missing filesystem launcher ${target.label}`);
  }
  if (target.os === "win32") {
    const launcher = new URL("proc-safe-spawn.exe", directory);
    assert.ok(existsSync(launcher), `missing breakaway launcher ${target.label}`);
    verifyWindowsRuntime(readFileSync(launcher), target.cpu, { dll: false });
  }
  await pack(directory);
}
await pack(new URL("../", import.meta.url));
writeFileSync(join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
const registry = await startConsumerRegistry(artifacts);
const temp = mkdtempSync(join(tmpdir(), "proc-safe-consumer-"));
try {
  const env = { ...process.env, npm_config_registry: registry.registry, npm_config_userconfig: join(temp, "empty-npmrc"), npm_config_globalconfig: join(temp, "empty-global-npmrc"), npm_config_cache: join(temp, "cache") };
  for (const key of ["NODE_PATH", "NODE_OPTIONS", "NPM_TOKEN", "NODE_AUTH_TOKEN", "npm_config__authToken"]) delete env[key];
  writeFileSync(env.npm_config_userconfig, "");
  writeFileSync(env.npm_config_globalconfig, "");
  for (const manager of managers) {
    const cwd = join(temp, manager);
    mkdirSync(cwd);
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
    const args = ["install", `@openclaw/proc-safe@${rootPackage.version}`, "--ignore-scripts", "--registry", registry.registry];
    if (manager === "npm") args.push("--no-audit", "--no-fund");
    const command = manager === "npm" ? process.execPath : process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    await run(command, manager === "npm" ? [npm, ...args] : args, { cwd, env, timeout: 120_000, shell: manager === "pnpm" && process.platform === "win32" });
    // Imports in both threads must resolve against the isolated install.
    for (const script of ["package-consumer.mjs", "worker-result.mjs"]) {
      copyFileSync(new URL(script, import.meta.url), join(cwd, script));
    }
    await run(process.execPath, ["package-consumer.mjs", String(translated), host.package, ...nativeTargets.map(t => t.package)], {
      cwd, env: { ...env, PROC_SAFE_NATIVE: "require" }, timeout: 30_000,
    });
    console.log(`${manager} root-only install: native main + Worker + platform filtering passed`);
  }
  writeFileSync(join(output, "consumer-proof.json"), JSON.stringify({ platform: process.platform, arch: process.arch, target: host.label, packages: manifest, managers, passed: true }, null, 2) + "\n");
} finally {
  await registry.close();
  rmSync(temp, { recursive: true, force: true });
}
