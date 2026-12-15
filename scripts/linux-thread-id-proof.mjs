// The Worker stays alive while the main thread queries its kernel TID.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readlinkSync } from "node:fs";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { readProcessAncestry, readProcessIdentity } from "../dist/identity.js";
import { readProcessCommand } from "../dist/inspect.js";

function observe(tid) {
  return [
    readProcessIdentity(tid) === null,
    readProcessAncestry(tid) === null,
    readProcessCommand(tid) === null,
  ];
}

if (!isMainThread) {
  const tid = Number(readlinkSync("/proc/thread-self").split("/").at(-1));
  assert.ok(Number.isInteger(tid) && tid > 1 && tid !== process.pid);
  parentPort.once("message", () => parentPort.close());
  parentPort.postMessage({ tid, observations: observe(tid) });
} else {
  const worker = new Worker(new URL(import.meta.url));
  const exit = once(worker, "exit");
  try {
    const [{ tid, observations }] = await once(worker, "message");
    assert.deepEqual(observe(tid), [true, true, true], "main accepted a thread ID");
    assert.deepEqual(observations, [true, true, true], "Worker accepted a thread ID");
    assert.equal(readProcessIdentity(process.pid).pid, process.pid);
    assert.ok(readProcessCommand(process.pid));
  } finally {
    worker.postMessage("done");
    assert.deepEqual(await exit, [0]);
  }
}
