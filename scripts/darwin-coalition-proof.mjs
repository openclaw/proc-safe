import assert from "node:assert/strict";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { verifyInWorker } from "./worker-result.mjs";
import { readProcessCoalition } from "../dist/darwin.js";
import { readProcessIdentity } from "../dist/identity.js";

const pid = isMainThread ? Number(process.argv[2]) : workerData;
assert.notEqual(pid, process.pid);
assert.equal(readProcessIdentity(pid)?.pid, pid);
assert.throws(() => readProcessCoalition(pid), error => error.code === "incomplete");
if (isMainThread) {
  await verifyInWorker(import.meta.url, pid);
  console.log("live PID coalition observation stayed incomplete on main and Worker");
} else {
  parentPort.postMessage("verified");
}
