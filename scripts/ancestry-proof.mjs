import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readProcessAncestry, readProcessIdentity } from "../dist/identity.js";
import { assertUnallocatedPid } from "./identity-proof-assertions.mjs";
import { proveAncestryTransitions } from "./ancestry-transitions.mjs";
import { assertDefaultAncestry } from "./ancestry-proof-assertions.mjs";
import { inspectFixture } from "./inspection-fixture.mjs";

export async function proveAncestry() {
  assert.equal(proveAncestryTransitions(), 25);
  const full = readProcessAncestry(process.pid);
  assertDefaultAncestry(full, process.pid);
  const self = readProcessAncestry(process.pid, { throughPid: process.pid, maxDepth: 1 });
  assert.deepEqual(self.chain.map(identity => identity.pid), [process.pid]);
  assert.equal(self.complete, true);
  assert.equal(self.stoppedBy, "through-pid");

  const child = spawn(process.execPath, ["-e", "console.log(process.pid); process.stdin.resume()"], { stdio: ["pipe", "pipe", "inherit"] });
  await inspectFixture(child, pid => {
    assert.equal(pid, child.pid, "ancestry fixture did not report its own PID");
    const limited = readProcessAncestry(child.pid, { maxDepth: 1 });
    assert.deepEqual(limited.chain.map(identity => identity.pid), [child.pid]);
    assert.equal(limited.complete, false);
    assert.equal(limited.stoppedBy, "max-depth");
    const throughParent = readProcessAncestry(child.pid, { maxDepth: 2, throughPid: process.pid });
    assert.deepEqual(throughParent.chain.map(identity => identity.pid), [child.pid, process.pid]);
    assert.equal(throughParent.complete, true);
    assert.equal(throughParent.stoppedBy, "through-pid");
    let targetReads = 0;
    const throughSelf = readProcessAncestry(child.pid, {
      get throughPid() { return ++targetReads === 1 ? child.pid : process.pid; },
    });
    assert.equal(targetReads, 1);
    assert.deepEqual(throughSelf.chain.map(identity => identity.pid), [child.pid]);
    assert.equal(throughSelf.complete, true);
    assert.equal(throughSelf.stoppedBy, "through-pid");
  });
  // The released child's numeric PID may already belong to another process.
  assertUnallocatedPid(readProcessIdentity);
  assertUnallocatedPid(readProcessAncestry);
  return { checks: 6, stoppedBy: full.stoppedBy };
}
