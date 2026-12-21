import assert from "node:assert/strict";
import { isMainThread, parentPort } from "node:worker_threads";
import { verifyInWorker } from "./worker-result.mjs";
import { readProcessCommand } from "../dist/inspect.js";

// launchd is a live, protected process. Its denied arguments must not look absent.
assert.equal(process.platform, "darwin");
assert.throws(() => readProcessCommand(1), error => error.code === "access-denied");
if (isMainThread) {
  await verifyInWorker(import.meta.url);
  console.log("Darwin command denial verified on main and Worker");
} else { parentPort.postMessage("verified"); }
