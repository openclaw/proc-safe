import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { text as streamText } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { becomeChildSubreaper, childObservationSupported, collectOwnedChildExit, inspectChildWaitState, isChildSubreaper, isSupported, reapChild } from "../dist/reaper.js";
import { readProcessIdentity } from "../dist/identity.js";

assert.equal(process.versions.bun, undefined, "this is the Node/libuv reaper proof");
const pause = new Int32Array(new SharedArrayBuffer(4));
const contexts = ["owner", "worker", "owner-collect", "worker-collect"];
const notChild = { code: "operation-failed", details: { reason: "not-a-child" } };

function observationSupported(fixture) {
  const answer = execFileSync(fixture, ["--probe-observation"], { encoding: "utf8" }).trim();
  assert.ok(answer === "supported" || answer === "unsupported");
  const supported = answer === "supported";
  assert.equal(childObservationSupported(), supported);
  return supported;
}

function waitExited(pid) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const state = inspectChildWaitState(pid);
    if (state.kind === "exited") return state;
    assert.equal(state.kind, "running", "an owned child must not disappear before reaping");
    Atomics.wait(pause, 0, 0, 1);
  }
  assert.fail("child did not exit within the proof deadline");
}

function assertNoChildren() {
  assert.deepEqual(inspectChildWaitState(), { kind: "none" });
  for (const tid of readdirSync("/proc/self/task")) {
    try { assert.equal(readFileSync(`/proc/self/task/${tid}/children`, "utf8").trim(), ""); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

async function proveChild(pid, release, expected, directory) {
  let unrelated;
  let unrelatedClosed;
  try {
    assert.equal(readProcessIdentity(pid).parentPid, process.pid);
    assert.deepEqual(inspectChildWaitState(pid), { kind: "running" });
    assert.deepEqual(inspectChildWaitState(), { kind: "running" });
    assert.equal(reapChild(pid), null);
    assert.deepEqual(inspectChildWaitState(process.pid), { kind: "none" });
    assert.throws(() => reapChild(process.pid), notChild);

    const marker = join(directory, "exit-node");
    unrelated = spawn(process.execPath, ["-e", `
      const fs = require('node:fs');
      const timer = setInterval(() => {
        if (fs.existsSync(process.argv[1])) { clearInterval(timer); process.exit(37); }
      }, 1);
      process.stdout.write('ready');
    `, marker], { stdio: ["ignore", "pipe", "inherit"] });
    unrelatedClosed = once(unrelated, "close");
    const unrelatedExit = once(unrelated, "exit");
    await once(unrelated.stdout, "data");
    assert.deepEqual(inspectChildWaitState(unrelated.pid), { kind: "running" });

    await release();
    const exited = waitExited(pid);
    assert.deepEqual(exited, { kind: "exited", pid });
    assert.equal(Object.isFrozen(exited), true);
    // Repeated WNOWAIT observations leave the zombie and its exit status intact.
    for (let count = 0; count < 5; count++) {
      assert.deepEqual(inspectChildWaitState(pid), exited);
      assert.deepEqual(inspectChildWaitState(), exited);
      assert.equal(readProcessIdentity(pid).exited, true);
    }
    writeFileSync(marker, "exit");
    let reaped = false;
    const deadline = performance.now() + 5000;
    let observedNodeExit = false;
    while (performance.now() < deadline) {
      const next = inspectChildWaitState();
      // Only this fixture PID belongs to the native reaper. Never reap the
      // Node child, even if P_ALL happens to return it before libuv runs.
      if (!reaped && inspectChildWaitState(pid).kind === "exited") {
        const result = reapChild(pid);
        assert.deepEqual(result, { pid, ...expected });
        assert.equal(Object.isFrozen(result), true);
        reaped = true;
      }
      const nodeState = inspectChildWaitState(unrelated.pid);
      if (nodeState.kind !== "running") { observedNodeExit = true; break; }
      assert.notEqual(next.kind, "none", "a live child precludes extinction");
      Atomics.wait(pause, 0, 0, 1);
    }
    assert.equal(reaped, true);
    assert.equal(observedNodeExit, true);
    assert.deepEqual(inspectChildWaitState(pid), { kind: "none" });
    assert.throws(() => reapChild(pid), notChild);
    assert.deepEqual(await unrelatedExit, [37, null], "libuv must retain the Node child's exit status");
    assert.deepEqual(await unrelatedClosed, [37, null]);
    assertNoChildren();
  } finally {
    if (unrelated && unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill("SIGKILL");
    if (unrelatedClosed) await unrelatedClosed;
    const state = inspectChildWaitState(pid);
    if (state.kind === "running") process.kill(pid, "SIGKILL");
    if (state.kind !== "none") { waitExited(pid); reapChild(pid); }
  }
}

function proveCollection(pid, fifo, observation) {
  const fd = openSync(fifo, "w");
  let reaped = false;
  try {
    if (!observation) {
      assert.throws(() => inspectChildWaitState(pid), { code: "unsupported-platform" });
      assert.throws(() => inspectChildWaitState(), { code: "unsupported-platform" });
    }
    assert.deepEqual(collectOwnedChildExit(pid), { kind: "running" });
    assert.deepEqual(collectOwnedChildExit("all-owned"), { kind: "running" });
    assert.deepEqual(collectOwnedChildExit(process.pid), { kind: "none" });
    writeSync(fd, "e");
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const result = collectOwnedChildExit("all-owned");
      if (result.kind === "reaped") {
        assert.equal(result.pid, pid);
        reaped = true;
        break;
      }
      assert.equal(result.kind, "running");
      Atomics.wait(pause, 0, 0, 1);
    }
    assert.ok(reaped, "the owner must collect its non-SIGCHLD child's exit");
    assert.deepEqual(collectOwnedChildExit("all-owned"), { kind: "none" });
    return { scenarios: 1 };
  } finally {
    closeSync(fd);
    if (!reaped && readProcessIdentity(pid)?.parentPid === process.pid) {
      process.kill(pid, "SIGKILL");
      const deadline = performance.now() + 5000;
      while (!reapChild(pid)) {
        assert.ok(performance.now() < deadline, "could not collect the fixture child");
        Atomics.wait(pause, 0, 0, 1);
      }
    }
  }
}

function releaseGate(gate) {
  return pipeline(["e"], gate);
}

async function proveClosedGate(directory) {
  const ready = join(directory, "closed-gate");
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    fs.closeSync(3);
    fs.writeFileSync(process.argv[1], "closed");
    process.stdin.resume();
  `, ready], { stdio: ["pipe", "ignore", "inherit", "pipe"] });
  const closed = once(child, "close");
  try {
    // Keep the local socket open until the first write observes the peer's loss.
    const deadline = performance.now() + 5000;
    while (!existsSync(ready) && performance.now() < deadline) Atomics.wait(pause, 0, 0, 1);
    assert.ok(existsSync(ready));
    await assert.rejects(releaseGate(child.stdio[3]), { code: "EPIPE" });
  } finally {
    child.stdio[3].destroy();
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
}

async function startAdopted(fixture, mode, directory) {
  const root = spawn(fixture, ["--adopt", mode], { cwd: directory, stdio: ["ignore", "pipe", "inherit", "pipe"] });
  const gate = root.stdio[3];
  try {
    const [status, text] = await Promise.all([once(root, "exit"), streamText(root.stdout)]);
    assert.deepEqual(status, [0, null]);
    const [pid, signalNumber] = text.trim().split(/\s+/u).map(Number);
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    assert.ok(Number.isInteger(signalNumber));
    return { pid, signalNumber, gate };
  } catch (error) {
    gate.destroy();
    throw error;
  }
}

async function proveAll({ fixture, wallPid, wallFifo, collection }) {
  assert.equal(isSupported(), true);
  assert.equal(isChildSubreaper(), false);
  becomeChildSubreaper();
  becomeChildSubreaper();
  assert.equal(isChildSubreaper(), true);
  if (collection) return proveCollection(wallPid, wallFifo, observationSupported(fixture));
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-reaper-owner-"));
  try {
    const fd = openSync(wallFifo, "w");
    try {
      await proveChild(wallPid, () => writeSync(fd, "e"), { exitCode: 42, signal: null, signalNumber: null }, directory);
    } finally { closeSync(fd); }
    for (const mode of ["exit", "signal", "rtmin", "rtmax"]) {
      const subdirectory = join(directory, mode);
      // A separate directory gives each libuv child an untouched exit marker.
      const { mkdirSync } = await import("node:fs");
      mkdirSync(subdirectory);
      const { pid, signalNumber, gate } = await startAdopted(fixture, mode, subdirectory);
      try {
        if (mode === "signal") assert.equal(signalNumber, 15);
        if (mode === "rtmin" || mode === "rtmax") {
          assert.ok(signalNumber >= 34 && signalNumber <= 64);
          if (mode === "rtmax") assert.equal(signalNumber, 64);
        }
        await proveChild(pid, () => releaseGate(gate), mode === "exit"
          ? { exitCode: 23, signal: null, signalNumber: null }
          : { exitCode: null, signal: mode === "signal" ? "SIGTERM" : null, signalNumber }, subdirectory);
      } finally { gate.destroy(); }
    }
    assertNoChildren();
    return { scenarios: 5 };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function proveTraceStop(pid, selection) {
  assert.deepEqual(inspectChildWaitState(pid), { kind: "running" });
  assert.throws(() => inspectChildWaitState(), { code: "incomplete" });
  // The stop remains pending until a consuming wait observes it.
  const consume = selection === "all" ? () => collectOwnedChildExit("all-owned")
    : selection === "reap" ? () => reapChild(pid) : () => collectOwnedChildExit(pid);
  assert.throws(consume, { code: "incomplete" });
  assert.deepEqual(collectOwnedChildExit(pid), { kind: "running" });
}

function proveAbandonedChildren(fixture, directory) {
  // The fixture execs this failing owner after its clone is ready on the FIFO.
  // As subreaper we can observe and collect that clone even if startup failed.
  becomeChildSubreaper();
  const failed = spawnSync(fixture, ["--launch", join(directory, "failed.fifo"), process.execPath,
    "-e", "process.stdout.write(process.argv[1]);process.exitCode=17", "--"],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 5000 });
  assert.equal(failed.status, 17);
  const orphan = Number(failed.stdout);
  assert.ok(Number.isSafeInteger(orphan) && orphan > 1);
  let exit;
  try {
    waitExited(orphan);
  } finally {
    if (inspectChildWaitState(orphan).kind === "running") {
      process.kill(orphan, "SIGKILL");
      waitExited(orphan);
    }
    exit = reapChild(orphan);
  }
  assert.equal(exit.signal, "SIGKILL");
  const adopted = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "exit-after-adoption", fixture, directory],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 10000 });
  assert.equal(adopted.status, 17);
  const abandoned = Number(adopted.stdout);
  assert.ok(Number.isSafeInteger(abandoned) && abandoned > 1);
  try {
    waitExited(abandoned);
  } finally {
    if (inspectChildWaitState(abandoned).kind === "running") {
      process.kill(abandoned, "SIGKILL");
      waitExited(abandoned);
    }
    exit = reapChild(abandoned);
  }
  assert.equal(exit.exitCode, 92);
}

function proveTracedChildren(fixture) {
  for (const context of ["main", "worker"]) {
    for (const selection of ["pid", "all", "reap"]) {
      execFileSync(fixture, ["--trace", process.execPath, fileURLToPath(new URL(import.meta.url)),
        `trace-${context}-${selection}`], { timeout: 5000 });
    }
  }
}

if (!isMainThread) {
  if (workerData.tracePid) proveTraceStop(workerData.tracePid, workerData.selection);
  else parentPort.postMessage(await proveAll(workerData));
} else if (process.argv[2]?.startsWith("trace-")) {
  const [, context, selection] = process.argv[2].split("-");
  const pid = Number(process.argv[3]);
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  try {
    if (context === "worker") {
      const worker = new Worker(new URL(import.meta.url), { workerData: { tracePid: pid, selection } });
      assert.deepEqual(await once(worker, "exit"), [0]);
    } else proveTraceStop(pid, selection);
  } finally {
    // Only signal a direct, unreaped child. The fixture owns its wait slot;
    // PR_SET_PDEATHSIG also covers failure before ownership can be established.
    const state = inspectChildWaitState(pid);
    if (state.kind === "running" && readProcessIdentity(pid)?.parentPid === process.pid) {
      process.kill(pid, "SIGKILL");
      waitExited(pid);
      assert.equal(reapChild(pid).signal, "SIGKILL");
    } else if (state.kind === "exited") reapChild(pid);
  }
} else if (process.argv[2] === "exit-after-adoption") {
  becomeChildSubreaper();
  const { pid, gate } = await startAdopted(process.argv[3], "exit", process.argv[4]);
  assert.equal(readProcessIdentity(pid).parentPid, process.pid);
  assert.deepEqual(inspectChildWaitState(pid), { kind: "running" });
  // Simulate loss of the owner's descriptors while the descendant is still blocked.
  assert.ok(!gate.destroyed);
  writeSync(1, String(pid));
  process.exit(17);
} else if (contexts.includes(process.argv[2])) {
  const input = { fixture: process.argv[3], wallPid: Number(process.argv[4]), wallFifo: process.argv[5], collection: process.argv[2].endsWith("-collect") };
  if (process.argv[2].startsWith("owner")) console.log(JSON.stringify(await proveAll(input)));
  else {
    assert.equal(isChildSubreaper(), false);
    const worker = new Worker(new URL(import.meta.url), { workerData: input });
    const finished = once(worker, "exit");
    const [result] = await once(worker, "message");
    assert.deepEqual(await finished, [0]);
    assert.equal(isChildSubreaper(), true, "Worker subreaper setting is process-wide");
    if (input.collection) assert.deepEqual(collectOwnedChildExit("all-owned"), { kind: "none" });
    else assertNoChildren();
    console.log(JSON.stringify(result));
  }
} else {
  assert.equal(process.platform, "linux");
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-reaper-"));
  try {
    await proveClosedGate(directory);
    const fixture = join(directory, "fixture");
    execFileSync("cc", [fileURLToPath(new URL("../test/fixtures/linux-reaper.c", import.meta.url)), "-o", fixture]);
    const observation = observationSupported(fixture);
    let scenarios = 1; // Closed release gate.
    if (observation) {
      proveAbandonedChildren(fixture, directory);
      scenarios += 2;
    }
    for (const context of contexts.filter(name => observation || name.endsWith("-collect"))) {
      const result = execFileSync(fixture, ["--launch", join(directory, `${context}.fifo`),
        process.execPath, fileURLToPath(new URL(import.meta.url)), context, fixture],
      { encoding: "utf8", timeout: 10000 });
      const expected = context.endsWith("-collect") ? 1 : 5;
      assert.deepEqual(JSON.parse(result), { scenarios: expected });
      scenarios += expected;
    }
    if (observation) {
      proveTracedChildren(fixture);
      scenarios += 6;
    }
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, contexts: 2, observation, scenarios }));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
