import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { WindowsJob } from "../src/windows-job.js";

const mocks = vi.hoisted(() => {
  const child = { pid: 123, readStdout: vi.fn(), readStderr: vi.fn(), exitCode: vi.fn(), writeStdin: vi.fn(), closeStdin: vi.fn(), close: vi.fn() };
  const job = { spawn: vi.fn(() => child), close: vi.fn() };
  return { child, job, binding: { createWindowsJob: () => job, openWindowsJob: vi.fn(), openPinnedProcess: vi.fn(), isCurrentProcessInJob: vi.fn() } };
});
vi.mock("../src/native.js", () => ({ getNativeBinding: () => mocks.binding, validatePid: vi.fn() }));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const arch = Object.getOwnPropertyDescriptor(process, "arch")!;
beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "arch", { value: "x64" });
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  Object.defineProperty(process, "arch", arch);
});
const options = { executable: "example.exe", commandLine: "example.exe" };

test("closing a job relinquishes ownership before a reentrant or failing native close", () => {
  const job = WindowsJob.create();
  const cause = new Error("native close failed");
  mocks.job.close.mockImplementationOnce(() => {
    job.close();
    throw cause;
  });
  expect(() => job.close()).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
  job[Symbol.dispose]();
  expect(mocks.job.close).toHaveBeenCalledTimes(1);
  expect(() => job.spawn(options)).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  expect(mocks.job.spawn).not.toHaveBeenCalled();
});

test("unsupported stdin fails before native spawn", () => {
  const job = WindowsJob.create();
  // @ts-expect-error runtime validation for JavaScript callers
  expect(() => job.spawn({ ...options, stdin: "inherit" })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  expect(mocks.job.spawn).not.toHaveBeenCalled();
});

test("empty and non-Buffer inputs fail before reaching native code, without echoing input", () => {
  const child = WindowsJob.create().spawn({ ...options, stdin: "pipe" });
  for (const bytes of [Buffer.alloc(0), "synthetic-private-value", new Uint8Array([1]), null, undefined]) {
    try {
      // @ts-expect-error runtime validation for JavaScript callers
      child.writeStdin(bytes);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: "invalid-argument" });
      expect(String(error)).not.toContain("synthetic-private-value");
    }
  }
  expect(mocks.child.writeStdin).not.toHaveBeenCalled();
});

test("stdin uses the Buffer's actual view and byte length", () => {
  const child = WindowsJob.create().spawn({ ...options, stdin: "pipe" });
  const invalid = expect.objectContaining({ code: "invalid-argument" });
  const empty = Object.defineProperty(Buffer.alloc(0), "length", { value: 1 });
  const throwingChain = Object.setPrototypeOf(new Uint8Array(1), new Proxy({}, {
    getPrototypeOf() { throw new Error("unexpected prototype"); },
  }));
  for (const bytes of [Object.create(Buffer.prototype), Object.setPrototypeOf(new Uint16Array(1), Buffer.prototype), throwingChain, empty]) {
    expect(() => child.writeStdin(bytes)).toThrow(invalid);
  }
  expect(mocks.child.writeStdin).not.toHaveBeenCalled();
  const bytes = Buffer.from([42]);
  Object.defineProperties(bytes, {
    length: { get() { throw new Error("shadowed length"); } },
    byteLength: { get() { throw new Error("shadowed byte length"); } },
  });
  mocks.child.writeStdin.mockReturnValueOnce(1);
  expect(child.writeStdin(bytes)).toBe(1);
  expect(mocks.child.writeStdin.mock.calls[0]?.[0] === bytes).toBe(true);
});

test("closed child rejects further input operations", () => {
  const child = WindowsJob.create().spawn({ ...options, stdin: "pipe" });
  child.close(); child.close();
  for (const operation of [() => child.closeStdin(), () => child.writeStdin(Buffer.from([1]))]) {
    expect(operation).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
  expect(mocks.child.writeStdin).not.toHaveBeenCalled();
});
