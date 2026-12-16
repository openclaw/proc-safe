import assert from "node:assert/strict";
import { once } from "node:events";
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";
import { readProcessCoalition } from "../dist/darwin.js";
import { readProcessIdentity } from "../dist/identity.js";

const pid = isMainThread ? Number(process.argv[2]) : workerData;
assert.notEqual(pid, process.pid);
assert.equal(readProcessIdentity(pid)?.pid, pid);
assert.throws(() => readProcessCoalition(pid), error => error.code === "incomplete");
if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url), { workerData: pid });
  const exit = once(worker, "exit");
  assert.deepEqual(await once(worker, "message"), ["verified"]);
  assert.deepEqual(await exit, [0]);
  console.log("live PID coalition observation stayed incomplete on main and Worker");
} else {
  parentPort.postMessage("verified");
}
