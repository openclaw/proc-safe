import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { removeProofDirectory } from "./remove-proof-directory.mjs";

export async function checkDetachedFixture(fixtures) {
  const directory = mkdtempSync(join(tmpdir(), "proc-safe-detached-"));
  const script = join(directory, "child fixture.mjs");
  const output = join(directory, "receipt.json");
  const args = ["", "two words", 'a"quote', "tail\\", 'two\\\\"quotes', "café"];
  try {
    writeFileSync(script, `import { writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { hasConsoleWindow } from ${JSON.stringify(new URL("../dist/test-support.js", import.meta.url).href)};
    const cwd = process.cwd();
    // Release the directory handle before publishing the receipt: Windows may
    // expose exit metadata before all process-owned handles finish closing.
    process.chdir(tmpdir());
    writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, args: process.argv.slice(3),
      cwd, console: hasConsoleWindow() }));`);
    const child = fixtures.spawnRawWithoutConsole({ executable: process.execPath, args: [script, output, ...args], cwd: directory });
    const pid = child.pid;
    assert.ok(Object.isFrozen(child));
    assert.ok(Number.isInteger(pid) && pid > 0);
    const deadline = Date.now() + 5000;
    let receipt;
    while (Date.now() < deadline) {
      try { receipt = JSON.parse(readFileSync(output, "utf8")); break; }
      catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
      await delay(10);
    }
    assert.ok(receipt, "detached child must write a receipt");
    assert.equal(receipt.pid, pid);
    assert.deepEqual(receipt.args, args);
    assert.equal(receipt.cwd.toLowerCase(), directory.toLowerCase());
    assert.equal(receipt.console, false);
    assert.equal(typeof fixtures.hasConsoleWindow(), "boolean");
    return "detached-console-free";
  } finally {
    // The child leaves its cwd before writing the receipt. Only directory locks
    // matter here; a later occupant of the reported PID is unrelated.
    await removeProofDirectory(directory);
  }
}
