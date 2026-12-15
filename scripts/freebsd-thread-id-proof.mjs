import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { readProcessAncestry, readProcessIdentity } from "../dist/identity.js";

function verify({ pid, tids }) {
  assert.equal(readProcessIdentity(pid)?.pid, pid);
  assert.equal(new Set([pid, ...tids]).size, 3);
  for (const tid of tids) {
    assert.ok(Number.isInteger(tid) && tid > 0);
    assert.equal(readProcessIdentity(tid), null);
    assert.equal(readProcessAncestry(tid), null);
  }
}

if (isMainThread) {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-thread-"));
  try {
    const exe = join(directory, "threads");
    execFileSync("cc", ["-pthread", fileURLToPath(new URL("../test/fixtures/freebsd-threads.c", import.meta.url)), "-o", exe]);
    const child = spawn(exe, [], { stdio: ["pipe", "pipe", "inherit"] });
    const closed = new Promise(resolve => child.once("close", (code, signal) => resolve([code, signal])));
    let started = false;
    try {
      await once(child, "spawn");
      started = true;
      const lines = createInterface({ input: child.stdout });
      const first = await lines[Symbol.asyncIterator]().next();
      assert.equal(first.done, false, "fixture did not report its thread IDs");
      const fixture = { pid: child.pid, tids: first.value.trim().split(/\s+/).map(Number) };
      assert.equal(fixture.tids.length, 2);
      verify(fixture);
      const worker = new Worker(new URL(import.meta.url), { workerData: fixture });
      assert.deepEqual(await once(worker, "exit"), [0]);
    } finally {
      if (started) child.stdin.end();
      const status = await closed;
      if (started) assert.deepEqual(status, [0, null]);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
} else {
  verify(workerData);
}
