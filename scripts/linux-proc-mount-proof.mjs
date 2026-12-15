import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, workerData } from "node:worker_threads";
import { ProcSafeError } from "../dist/errors.js";
import { readProcessIdentity } from "../dist/identity.js";
import { readProcessCommand } from "../dist/inspect.js";

function check(pid, name) {
  const readers = name === "stat" ? [readProcessIdentity, readProcessCommand] : [readProcessCommand];
  for (const read of readers) {
    assert.throws(() => read(pid), e => e instanceof ProcSafeError && e.code === "incomplete");
  }
}

if (process.argv[2] === "hold") {
  process.stdin.resume();
  process.stdout.write("ready\n");
} else if (isMainThread) {
  const children = [];
  try {
    for (const label of ["observed", "different"]) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "hold", label], { stdio: ["pipe", "pipe", "inherit"] });
      children.push({ child, closed: once(child, "close") });
      await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
    }
    const [target, donor] = children.map(({ child }) => child.pid);
    for (const name of ["cmdline", "stat"]) {
      const path = `/proc/${target}/${name}`;
      execFileSync("mount", ["--bind", `/proc/${donor}/${name}`, path]);
      try {
        check(target, name);
        const worker = new Worker(new URL(import.meta.url), { workerData: { target, name } });
        assert.deepEqual(await once(worker, "exit"), [0]);
      } finally { execFileSync("umount", [path]); }
      assert.equal(readProcessCommand(target).argv.at(-1), "observed");
    }
    const path = `/proc/${target}`;
    execFileSync("mount", ["--bind", `/proc/${donor}`, path]);
    try {
      children[1].child.stdin.end();
      await children[1].closed;
      check(target, "stat");
      const worker = new Worker(new URL(import.meta.url), { workerData: { target, name: "stat" } });
      assert.deepEqual(await once(worker, "exit"), [0]);
    } finally { execFileSync("umount", [path]); }
    assert.equal(readProcessIdentity(target).exited, false);
    console.log(JSON.stringify({ proof: "procfs-bind-mount", passed: true }));
  } finally {
    for (const { child, closed } of children) {
      if (!child.stdin.writableEnded) child.stdin.end();
      await closed;
    }
  }
} else {
  check(workerData.target, workerData.name);
}
