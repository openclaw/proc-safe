import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function checkRedirectedFdinfo(pid, fake) {
  const info = `/proc/${readlinkSync("/proc/thread-self")}/fdinfo`;
  execFileSync("mount", ["--bind", fake, info]);
  try { check(pid, "cmdline"); }
  finally { execFileSync("umount", [info]); }
}

if (process.argv[2] === "hold") {
  process.stdin.resume();
  process.stdout.write("ready\n");
} else if (isMainThread) {
  const children = [];
  const fake = mkdtempSync(join(tmpdir(), "proc-safe-fdinfo-"));
  try {
    for (let fd = 0; fd < 128; fd++) writeFileSync(join(fake, String(fd)), "mnt_id:\t1\n");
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
        if (name === "cmdline") checkRedirectedFdinfo(target, fake);
        const worker = new Worker(new URL(import.meta.url), { workerData: { target, name, fake } });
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
    rmSync(fake, { recursive: true, force: true });
    for (const { child, closed } of children) {
      if (!child.stdin.writableEnded) child.stdin.end();
      await closed;
    }
  }
} else {
  check(workerData.target, workerData.name);
  if (workerData.fake && workerData.name === "cmdline") checkRedirectedFdinfo(workerData.target, workerData.fake);
}
