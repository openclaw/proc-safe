import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

async function coldIdentity(url, scenario) {
  const marker = { reads: 0, calls: 0, cause: new Error("identity access"), scenario };
  globalThis[Symbol.for("proc-safe.cold-identity")] = marker;
  const { isSupported, readProcessIdentity } = await import(new URL("./identity.js", url));
  if (scenario === "data") {
    assert.throws(() => readProcessIdentity(42), { code: "helper-unavailable" });
    assert.equal(marker.reads, 1);
    assert.equal(marker.calls, 0);
  } else if (scenario === "throws") {
    for (let i = 0; i < 2; i++) {
      assert.throws(() => readProcessIdentity(42), e => e.code === "helper-unavailable" && e.cause === marker.cause);
    }
    assert.equal(marker.reads, 1);
    assert.equal(marker.calls, 0);
  } else {
    if (scenario === "probe") assert.equal(isSupported(), true);
    else assert.equal(readProcessIdentity(42), null);
    assert.equal(marker.reads, 1);
    assert.equal(marker.calls, scenario === "probe" ? 0 : 1);
    assert.throws(() => readProcessIdentity(42), e => e.code === "operation-failed" && e.cause === marker.cause);
    assert.equal(marker.reads, 2);
  }
  return { reads: marker.reads, calls: marker.calls };
}

async function observe(url, probe, scenario) {
  if (scenario) return coldIdentity(url, scenario);
  const { getProcSafeNativeStatus } = await import(url);
  const requests = new AsyncLocalStorage();
  globalThis[Symbol.for("proc-safe.status-proof")] = requests;
  const before = await requests.run("read-status", () => getProcSafeNativeStatus());
  for (const invalid of [null, 0, 1, "false", {}]) {
    await assert.rejects(getProcSafeNativeStatus({ probe: invalid }), { code: "invalid-argument" });
  }
  const cause = new Error("unreadable probe");
  await assert.rejects(getProcSafeNativeStatus({ get probe() { throw cause; } }),
    error => error.code === "operation-failed" && error.cause === cause);
  assert.deepEqual(await getProcSafeNativeStatus(), before);
  const after = await requests.run("probe", () => getProcSafeNativeStatus({ probe }));
  assert.deepEqual(await getProcSafeNativeStatus(), after);
  if (after.reason === "load-failed") {
    const { readProcessIdentity } = await import(new URL("./identity.js", url));
    assert.throws(() => readProcessIdentity(process.pid), { code: "helper-unavailable" });
  }
  const environment = process.env;
  let modeReads = 0;
  let firstMode = "off";
  process.env = new Proxy(environment, {
    get(target, key) {
      if (key === "PROC_SAFE_NATIVE") return ++modeReads === 1 ? firstMode : undefined;
      return Reflect.get(target, key);
    },
  });
  try {
    const snapshot = await getProcSafeNativeStatus({ probe: true });
    assert.equal(snapshot.mode, "off");
    assert.equal(snapshot.modeSource, "PROC_SAFE_NATIVE");
    assert.equal(snapshot.reason, "disabled");
    assert.equal(modeReads, 1);
    if (after.reason === "loaded") {
      modeReads = 0;
      firstMode = "auto";
      assert.equal((await getProcSafeNativeStatus({ probe: true })).reason, "loaded");
      assert.equal(modeReads, 1);
    }
  } finally {
    process.env = environment;
  }
  return { before, after };
}

if (!isMainThread) {
  parentPort.postMessage(await observe(workerData.url, workerData.probe, workerData.scenario));
} else if (process.argv.includes("--observe")) {
  const url = process.argv.at(-1);
  const scenario = process.argv.includes("--cold-identity") ? process.argv.at(-2) : undefined;
  const main = await observe(url, true, scenario);
  const worker = new Worker(new URL(import.meta.url), { workerData: { url, probe: true, scenario } });
  const exited = once(worker, "exit");
  const [result] = await once(worker, "message");
  assert.deepEqual(result, main);
  assert.deepEqual(await exited, [0]);
  console.log(JSON.stringify(main));
} else {
  const url = new URL("../dist/index.js", import.meta.url).href;
  const observations = [];
  function check(entry, reason, loaded = false) {
    assert.equal(entry.after.reason, reason);
    assert.equal(entry.after.loaded, loaded);
    assert.equal(entry.after.modeSource, "PROC_SAFE_NATIVE");
    for (const value of Object.values(entry.after)) {
      if (typeof value === "string") assert.ok(!value.includes("PRIVATE_SENTINEL"));
    }
    observations.push(reason);
  }
  function child(entryUrl, mode, runner = import.meta.url, extra = []) {
    return JSON.parse(execFileSync(process.execPath, [...(process.versions.bun ? ["--no-install"] : []), fileURLToPath(runner), "--observe", ...extra, entryUrl], {
      encoding: "utf8", env: { ...process.env, PROC_SAFE_NATIVE: mode }, timeout: 10_000,
      cwd: dirname(fileURLToPath(runner)),
    }));
  }
  const off = child(url, "off");
  check(off, "disabled");
  assert.equal(off.before.reason, "disabled");
  if (process.env.PROC_SAFE_NATIVE === "require") {
    const real = child(url, "require");
    check(real, "loaded", true);
    assert.equal(real.before.reason, "not-probed");
    assert.equal(real.after.packageVersion, JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
  }
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-status-"));
  try {
    cpSync(new URL("../dist", import.meta.url), join(directory, "dist"), { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(directory, "package.json"));
    cpSync(new URL(import.meta.url), join(directory, "observer.mjs"));
    const runner = pathToFileURL(join(directory, "observer.mjs"));
    const isolatedUrl = pathToFileURL(join(directory, "dist/index.js")).href;
    const missing = child(isolatedUrl, "require", runner);
    check(missing, "package-missing");
    assert.equal(missing.before.reason, "not-probed");
    assert.equal(missing.after.loadErrorCode, undefined);
    const packagePath = join(directory, "node_modules", missing.after.packageName);
    mkdirSync(packagePath, { recursive: true });
    writeFileSync(join(packagePath, "package.json"), JSON.stringify({ main: "index.cjs" }));
    writeFileSync(join(packagePath, "index.cjs"), `
      const marker = globalThis[Symbol.for("proc-safe.cold-identity")];
      module.exports = { get readProcessIdentity() {
        marker.reads++;
        if (marker.scenario === "data") return true;
        if (marker.scenario === "throws" || marker.reads > 1) throw marker.cause;
        return function(pid) {
          if (this !== module.exports || pid !== 42) throw new Error("lost addon receiver or PID");
          marker.calls++;
          return null;
        };
      }};
    `);
    for (const mode of ["auto", "require"]) for (const scenario of ["call", "probe", "throws", "data"]) {
      child(isolatedUrl, mode, runner, ["--cold-identity", scenario]);
    }
    const checkContext = `
      const requests = globalThis[Symbol.for("proc-safe.status-proof")];
      if (requests.getStore() !== undefined) throw new Error("request retained");
      module.exports = {
        get readProcessIdentity() {
          if (requests.getStore() !== undefined) throw new Error("probe retained");
          return () => null;
        }
      };
    `;
    for (const [source, reason, code] of [
      ['require("PRIVATE_SENTINEL_missing_dependency")', "load-failed", "MODULE_NOT_FOUND"],
      ['throw Object.assign(new Error("PRIVATE_SENTINEL/path"), { code: "ERR_DLOPEN_FAILED" })', "load-failed", "ERR_DLOPEN_FAILED"],
      ['throw Object.assign(new Error("PRIVATE_SENTINEL/path"), { code: "PRIVATE_SENTINEL/code" })', "load-failed", "UNKNOWN"],
      ['throw { get code() { throw new Error("PRIVATE_SENTINEL"); } }', "load-failed", "UNKNOWN"],
      ['module.exports = { get readProcessIdentity() { throw new Error("PRIVATE_SENTINEL"); } }', "load-failed", "UNKNOWN"],
      [checkContext, "loaded", undefined],
      ['module.exports = {}', "capability-missing", undefined],
    ]) {
      writeFileSync(join(packagePath, "index.cjs"), source);
      const observation = child(isolatedUrl, "require", runner);
      check(observation, reason, reason === "loaded");
      assert.equal(observation.after.loadErrorCode, code);
      assert.equal(observation.before.reason, "not-probed");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ platform: process.platform, runtime: process.versions.bun ? "bun" : "node", contexts: ["main", "worker"], observations }));
}
