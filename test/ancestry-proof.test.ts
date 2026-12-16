import { spawn } from "node:child_process";
import { expect, test, vi } from "vitest";
import { proveAncestry } from "../scripts/ancestry-proof.mjs";

vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

test.runIf(process.env.PROC_SAFE_NATIVE === "require").each([
  ["silent exit", "process.exit(0)", "did not report a complete process ID"],
  ["wrong PID", "console.log(process.ppid); process.stdin.resume()", "did not report its own PID"],
])("the ancestry proof rejects a fixture with %s and joins it", async (_name, program, message) => {
  const native = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  let child: ReturnType<typeof spawn> | undefined;
  vi.mocked(spawn).mockImplementationOnce(() => {
    child = native.spawn(process.execPath, ["-e", program], { stdio: ["pipe", "pipe", "inherit"] });
    return child;
  });
  await expect(proveAncestry()).rejects.toThrow(message);
  expect(child?.exitCode).toBe(0);
});
