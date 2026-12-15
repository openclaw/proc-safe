import { spawn } from "node:child_process";
import { expect, test, vi } from "vitest";
import { inspectFixture } from "../scripts/inspection-fixture.mjs";

function fixture(code: string) {
  return spawn(process.execPath, ["-e", code], { stdio: ["pipe", "pipe", "inherit"] });
}

test("reads the complete PID line and releases the fixture when inspection throws", async () => {
  const child = fixture("const pid = String(process.pid); process.stdout.write(pid.slice(0, 1)); setImmediate(() => console.log(pid.slice(1))); process.stdin.resume()");
  const failure = new Error("inspection stopped");
  await expect(inspectFixture(child, (pid: number) => { expect(pid).toBe(child.pid); throw failure; }))
    .rejects.toBe(failure);
  expect(child.exitCode).toBe(0);
});

test.each(["-1", "0", "4294967296", "7x"])("releases a fixture reporting %s without inspecting it", async report => {
  const child = fixture(`console.log(${JSON.stringify(report)}); process.stdin.resume()`);
  const inspect = vi.fn();
  await expect(inspectFixture(child, inspect)).rejects.toThrow();
  expect(inspect).not.toHaveBeenCalled();
  expect(child.exitCode).toBe(0);
});

test("detects early exit without a PID", async () => {
  await expect(inspectFixture(fixture("process.exit(0)"), vi.fn())).rejects.toThrow("did not report");
});

test("requires a clean exit after inspection succeeds", async () => {
  const child = fixture("console.log(process.pid); process.exitCode = 9; process.stdin.resume()");
  await expect(inspectFixture(child, vi.fn())).rejects.toThrow();
  expect(child.exitCode).toBe(9);
});
