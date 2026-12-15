import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker, isMainThread, workerData } from "node:worker_threads";
import { readlinkSync } from "node:fs";
import { readProcessIdentity } from "../dist/identity.js";
import { readProcessCommand } from "../dist/inspect.js";
import { ProcSafeError } from "../dist/errors.js";

const mode = isMainThread ? process.argv[2] : workerData;
assert.equal(process.pid, mode === "coincident" ? 41 : 1);
if (mode === "inherited" || mode === "coincident") {
  assert.equal(readlinkSync("/proc/self") === String(process.pid), mode === "coincident");
  for (const read of [readProcessIdentity, readProcessCommand]) {
    assert.throws(() => read(process.pid), e => e instanceof ProcSafeError && e.code === "incomplete");
  }
} else {
  assert.equal(mode, "matched");
  assert.equal(readlinkSync("/proc/self"), String(process.pid));
  assert.equal(readProcessIdentity(process.pid).parentPid, process.ppid);
  assert.equal(readProcessCommand(process.pid).executable, readlinkSync("/proc/self/exe"));
}
if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url), { workerData: mode });
  assert.deepEqual(await once(worker, "exit"), [0]);
  console.log(JSON.stringify({ proof: "linux-pid-view", mode, passed: true }));
}
