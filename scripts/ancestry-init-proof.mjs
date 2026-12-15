import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { readProcessAncestry } from "../dist/identity.js";
import { ProcSafeError } from "../dist/errors.js";

// Run in fresh isolates so even the first native load would be observable.
process.env.PROC_SAFE_NATIVE = "require";
let nativeLoads = 0;
process.dlopen = () => {
  nativeLoads++;
  throw new Error("init-process rejection must precede native loading");
};
for (const pid of [-1, 0, 1]) {
  assert.throws(() => readProcessAncestry(pid), error => error instanceof ProcSafeError
    && error.code === "invalid-argument" && error.details?.reason === "init-process");
}
let coercions = 0;
const object = { [Symbol.toPrimitive]() { coercions++; throw new Error("unexpected PID conversion"); } };
for (const pid of [Symbol("pid"), object, "1", 1n, null]) {
  assert.throws(() => readProcessAncestry(pid), error => error instanceof ProcSafeError
    && error.code === "invalid-argument" && error.details?.reason !== "init-process");
}
assert.equal(coercions, 0);
for (const failing of ["maxDepth", "throughPid"]) {
  const cause = new Error("option failed");
  const reads = [];
  const options = new Proxy({}, {
    get(_target, key) {
      reads.push(key);
      if (key === failing) throw cause;
      return undefined;
    },
  });
  assert.throws(() => readProcessAncestry(42, options), error => error instanceof ProcSafeError
    && error.code === "operation-failed" && error.cause === cause);
  assert.deepEqual(reads, failing === "maxDepth" ? ["maxDepth"] : ["maxDepth", "throughPid"]);
}
assert.equal(nativeLoads, 0);
if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url));
  const exited = once(worker, "exit");
  assert.deepEqual(await once(worker, "message"), ["verified"]);
  assert.deepEqual(await exited, [0]);
  console.log("init-process rejection precedes native loading on main and Worker");
} else {
  parentPort.postMessage("verified");
}
