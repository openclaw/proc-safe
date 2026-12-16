import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { readWorkerResult } from "./worker-result.mjs";
import { releaseRetainedFixture } from "./windows-pin-proof-assertions.mjs";
import { hostNativeTarget } from "./native-targets.mjs";
import { readProcessIdentity } from "../dist/identity.js";
import { readProcessCommand } from "../dist/inspect.js";
import { ProcSafeError } from "../dist/errors.js";
import { PinnedProcess } from "../dist/windows-job.js";

export async function proveRetainedExit() {
  const target = hostNativeTarget();
  const fixture = fileURLToPath(new URL(`../target/${target.rust}/release/proc-safe-retained-fixture.exe`, import.meta.url));
  const helper = spawn(fixture, [process.versions.bun ? "node.exe" : process.execPath], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(helper, "close");
  let owner;
  try {
    const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
    const pid = Number((await lines.next()).value);
    assert.ok(Number.isInteger(pid) && pid > 0);
    const alive = readProcessIdentity(pid);
    assert.equal(alive.pid, pid);
    assert.equal(alive.exited, false);
    owner = PinnedProcess.open(pid, { access: "lifetime-owner", expect: { startTimeMicros: alive.startTimeMicros } });
    assert.deepEqual(owner.identity, alive);
    helper.stdin.write("exit\n");
    assert.equal((await lines.next()).value, "retained");
    const retained = readProcessIdentity(pid);
    assert.equal(retained.exited, true);
    assert.deepEqual(owner.identity, retained);
    assert.equal(retained.pid, alive.pid);
    assert.equal(retained.startTimeMicros, alive.startTimeMicros);
    // The helper and pin still hold this exited object. Its PID cannot be reused here.
    assert.throws(() => readProcessCommand(pid), error => error instanceof ProcSafeError &&
      ["operation-failed", "incomplete", "access-denied", "layout-mismatch"].includes(error.code));
    const worker = new Worker(new URL("./worker-proof.mjs", import.meta.url), { workerData: { pid } });
    const observation = await readWorkerResult(worker);
    assert.deepEqual(observation.identity, retained);
  } finally {
    await releaseRetainedFixture(owner, helper.stdin, closed);
  }
}
