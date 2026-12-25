import assert from "node:assert/strict";
import { verifyInWorker } from "./worker-result.mjs";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { ProcSafeError } from "../dist/errors.js";
import { readProcessAncestry, readProcessIdentity } from "../dist/identity.js";
import { readProcessCommand, listProcesses } from "../dist/inspect.js";
import { PinnedProcess } from "../dist/windows-job.js";

function denied(error) {
  return error instanceof ProcSafeError && error.code === "access-denied";
}

// Windows can still list a live process whose handle it refuses. The parent passes the identity it read before denial.
const listed = process.env.PROC_SAFE_LISTED_IDENTITY ? JSON.parse(process.env.PROC_SAFE_LISTED_IDENTITY) : undefined;

function assertDenied(pid) {
  assert.ok(Number.isInteger(pid) && pid > 0);
  if (listed) {
    assert.deepEqual(readProcessIdentity(pid), listed);
    assert.deepEqual(readProcessAncestry(pid).chain[0], listed);
  } else {
    assert.throws(() => readProcessIdentity(pid), denied);
    assert.throws(() => readProcessAncestry(pid), denied);
  }
  if (process.platform === "win32") {
    assert.throws(() => PinnedProcess.open(pid), denied);
    assert.throws(() => readProcessCommand(pid), denied);
  }
  if (listed) {
    const rows = listProcesses({ timeoutMs: 5000, includeCommand: true });
    assert.deepEqual(rows.find(row => row.pid === pid), { pid, owner: "unknown" });
    assert.deepEqual(listProcesses({ timeoutMs: 5000, includeCommand: true, pids: [pid] }), [{ pid, owner: "unknown" }]);
  }
}

if (!isMainThread) {
  assertDenied(workerData.pid);
  parentPort.postMessage("verified");
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pid = Number(process.argv[2]);
  assertDenied(pid);
  await verifyInWorker(import.meta.url, { pid });
  console.log("permission denial verified on main and Worker");
}
