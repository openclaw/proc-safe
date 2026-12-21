import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import * as darwin from "@openclaw/proc-safe/darwin";
import { prepareFilesystemRestrictedLaunch } from "@openclaw/proc-safe/filesystem-launch";
import * as identity from "@openclaw/proc-safe/identity";
import * as inspect from "@openclaw/proc-safe/inspect";
import * as systemd from "@openclaw/proc-safe/systemd";
import * as windowsJobs from "@openclaw/proc-safe/windows-job";
import * as windowsToken from "@openclaw/proc-safe/windows-token";
import { readWorkerResult } from "./worker-result.mjs";

if (process.platform === "linux") {
  const launch = prepareFilesystemRestrictedLaunch({
    executable: process.execPath,
    args: ["-e", 'process.stdout.write("filesystem-launch")'],
    readOnlyPaths: ["/"],
    readWritePaths: [],
  });
  assert.equal(execFileSync(launch.command, launch.args, { encoding: "utf8" }), "filesystem-launch");
}
assert.equal(windowsToken.isSupported(), process.platform === "win32");
assert.equal(windowsJobs.isSupported(), process.platform === "win32");
if (process.platform === "win32") {
  assert.equal(windowsToken.readCurrentAppContainerSid(), null);
  const job = windowsJobs.WindowsJob.create();
  try { assert.deepEqual(job.processIds(), []); }
  finally { job.close(); }
}
assert.equal(typeof systemd.isSupported(), "boolean");
if (inspect.isSupported()) assert.ok(inspect.readProcessCommand(process.pid).argv.length > 0);

if (isMainThread) {
  const [translation, host, ...packages] = process.argv.slice(2);
  const translated = translation === "true";
  assert.ok(identity.isSupported());
  assert.equal(identity.readProcessIdentity(process.pid).pid, process.pid);
  assert.equal(darwin.isSupported(), process.platform === "darwin");
  assert.equal(typeof systemd.SystemdBus.connectPrivatePeer, "function");
  if (process.platform !== "linux") assert.equal(systemd.isSupported(), false);
  assert.equal(inspect.isSupported(), ["darwin", "linux", "win32"].includes(process.platform) && !translated);
  if (translated) assert.throws(() => inspect.readProcessCommand(process.pid), { code: "unsupported-platform" });

  const require = createRequire(import.meta.url);
  const fromRoot = createRequire(require.resolve("@openclaw/proc-safe/package.json"));
  assert.equal(Object.hasOwn(fromRoot(host), "failNextWindowsJobAssignment"), false);
  for (const name of packages) {
    if (name === host) assert.ok(fromRoot.resolve(name));
    else assert.throws(() => fromRoot.resolve(name));
  }
  assert.equal(await readWorkerResult(new Worker(new URL(import.meta.url))), process.pid);
} else {
  assert.equal(typeof systemd.SystemdBus.connectBroker, "function");
  parentPort.postMessage(identity.readProcessIdentity(process.pid).pid);
}
