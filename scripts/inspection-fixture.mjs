import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";

// Closing our end of stdin releases the fixture, even when its PID report is invalid.
export async function inspectFixture(child, inspect) {
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve([code, signal])));
  let pid;
  let status;
  try {
    await once(child, "spawn");
    const lines = createInterface({ input: child.stdout });
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert.match(value ?? "", /^[1-9]\d*$/, "fixture did not report a process ID");
    pid = Number(value);
    assert.ok(Number.isSafeInteger(pid) && pid <= 0xffffffff, "fixture process ID is out of range");
    await inspect(pid);
  } finally {
    child.stdin.end();
    status = await closed;
  }
  assert.deepEqual(status, [0, null]);
  return pid;
}
