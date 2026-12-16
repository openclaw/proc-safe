import assert from "node:assert/strict";
import { once } from "node:events";

// A final fragment at EOF is not a complete PID report.
async function readPid(output) {
  let line = "";
  for await (const chunk of output.iterator({ destroyOnReturn: false })) {
    const newline = chunk.indexOf(10);
    const length = newline < 0 ? chunk.length : newline;
    assert.ok(line.length + length <= 11, "fixture process ID is out of range");
    line += chunk.toString("latin1", 0, length);
    if (newline < 0) continue;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    assert.match(line, /^[1-9]\d*$/, "fixture did not report a process ID");
    const pid = Number(line);
    assert.ok(pid <= 0xffffffff, "fixture process ID is out of range");
    return pid;
  }
  assert.fail("fixture did not report a complete process ID");
}

// Closing our end of stdin releases the fixture, even when its PID report is invalid.
export async function inspectFixture(child, inspect) {
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve([code, signal])));
  let pid;
  let status;
  try {
    await once(child, "spawn");
    pid = await readPid(child.stdout);
    await inspect(pid);
  } finally {
    child.stdin.end();
    status = await closed;
  }
  assert.deepEqual(status, [0, null]);
  return pid;
}
