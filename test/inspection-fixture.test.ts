import { spawn } from "node:child_process";
import { expect, test, vi } from "vitest";
import { hostNativeTarget } from "../scripts/native-targets.mjs";
import { readProcessIdentity } from "../src/identity.js";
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

test.each(["", "7", "7\r"])("rejects an unterminated PID report at EOF", async fragment => {
  const inspect = vi.fn();
  const child = fixture(`process.stdout.write(${JSON.stringify(fragment)})`);
  await expect(inspectFixture(child, inspect)).rejects.toThrow("did not report a complete process ID");
  expect(inspect).not.toHaveBeenCalled();
});

test("accepts a CRLF-terminated PID", async () => {
  const child = fixture("process.stdout.write(process.pid + String.fromCharCode(13, 10)); process.stdin.resume()");
  await expect(inspectFixture(child, vi.fn())).resolves.toBe(child.pid);
});

test("requires a clean exit after inspection succeeds", async () => {
  const child = fixture("console.log(process.pid); process.exitCode = 9; process.stdin.resume()");
  await expect(inspectFixture(child, vi.fn())).rejects.toThrow();
  expect(child.exitCode).toBe(9);
});

test.runIf(process.platform === "darwin" && process.env.PROC_SAFE_NATIVE === "require")(
  "the launcher reaps its suspended child when inspection fails", async () => {
    const target = hostNativeTarget();
    const child = spawn(`target/${target.rust}/release/proc-safe-inspect-fixture`,
      ["--suspended", process.execPath, "-e", "process.exit(23)"], { stdio: ["pipe", "pipe", "inherit"], detached: true });
    const failure = new Error("stop suspended inspection");
    let observedPid = 0;
    let observedBirth = 0;
    await expect(inspectFixture(child, (pid: number) => {
      const identity = readProcessIdentity(pid);
      if (!identity) throw new Error("suspended child is missing");
      expect(identity.parentPid).toBe(child.pid);
      observedPid = pid;
      observedBirth = identity.startTimeMicros;
      throw failure;
    })).rejects.toBe(failure);
    expect(child.exitCode).toBe(0);
    // A reused PID can already name a different process.
    expect(readProcessIdentity(observedPid)?.startTimeMicros).not.toBe(observedBirth);
  });
