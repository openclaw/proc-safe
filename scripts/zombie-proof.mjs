import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { assertSameIdentity, readAfterClose } from "./identity-proof-assertions.mjs";
import { readProcessIdentity } from "../dist/identity.js";

async function workerIdentity(pid) {
  const worker = new Worker(new URL("./worker-proof.mjs", import.meta.url), { workerData: { pid } });
  const exit = once(worker, "exit");
  const [observation] = await once(worker, "message");
  assert.deepEqual(await exit, [0]);
  return observation.identity;
}

export async function proveZombie() {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-zombie-"));
  let helper;
  let closed;
  try {
    const executable = join(directory, "zombie");
    execFileSync("cc", [fileURLToPath(new URL("../test/fixtures/posix-zombie.c", import.meta.url)), "-pthread", "-o", executable]);
    helper = spawn(executable, [], { stdio: ["pipe", "pipe", "inherit"] });
    closed = once(helper, "close");
    const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
    const pid = Number((await lines.next()).value);
    assert.ok(Number.isInteger(pid) && pid > 0);
    if (process.platform === "linux") {
      const deadline = performance.now() + 5000;
      while (!/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) {
        assert.ok(performance.now() < deadline, "thread-group leader did not exit");
        await delay(5);
      }
      helper.stdin.write("p");
      assert.equal((await lines.next()).value, "alive");
      assert.equal((await workerIdentity(pid)).exited, false);
    }
    const alive = readProcessIdentity(pid);
    assert.equal(alive.pid, pid);
    assert.equal(alive.exited, false);
    helper.stdin.write("e");
    assert.equal((await lines.next()).value, "zombie");
    const zombie = readProcessIdentity(pid);
    assert.equal(zombie.exited, true);
    assert.equal(zombie.pid, alive.pid);
    assertSameIdentity({ ...zombie, exited: false }, alive);
    assert.equal(zombie.startTimeSinceBootMicros, alive.startTimeSinceBootMicros);
    assertSameIdentity(await workerIdentity(pid), zombie);
    helper.stdin.end("r");
    assert.deepEqual(await closed, [0, null]);
    readAfterClose(pid, alive);
  } finally {
    if (helper && helper.exitCode === null) {
      helper.stdin.end("r");
      await closed;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}
