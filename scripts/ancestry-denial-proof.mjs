import assert from "node:assert/strict";
import { isMainThread, parentPort } from "node:worker_threads";
import { verifyInWorker } from "./worker-result.mjs";
import { readProcessAncestry } from "../dist/identity.js";

const ancestry = readProcessAncestry(process.pid);
assert.equal(ancestry.chain[0].pid, process.pid);
assert.ok(ancestry.chain.every(identity => identity.pid > 1));
assert.equal(ancestry.complete, false);
assert.equal(ancestry.stoppedBy, "unreadable-parent");
if (isMainThread) {
  await verifyInWorker(import.meta.url);
  console.log("unreadable parent preserves ancestry on main and Worker");
} else {
  parentPort.postMessage("verified");
}
