import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test, expect, vi } from "vitest";
import { readProcessCommand, listProcesses } from "../src/inspect.js";
import * as native from "../src/native.js";
import { ProcSafeError } from "../src/errors.js";
import { verifyWindowsRuntime } from "../scripts/windows-runtime.mjs";

const nativeDarwin = process.env.PROC_SAFE_NATIVE === "require" && process.platform === "darwin";
let censusDirectory: string | undefined;

beforeAll(() => {
  if (!nativeDarwin) return;
  censusDirectory = mkdtempSync(join(tmpdir(), "proc-safe-census-test-"));
  // Cold compiler/SDK startup is fixture setup, not part of the census deadline.
  execFileSync("cc", ["test/fixtures/darwin-census.c", "-o", join(censusDirectory, "census-child")]);
});

afterAll(() => {
  if (censusDirectory) rmSync(censusDirectory, { recursive: true, force: true });
});

test.each([0, -1, 1.2, NaN, Infinity, 0x1_0000_0000])("inspection rejects invalid PID %s", pid => {
  expect(() => readProcessCommand(pid)).toThrow(expect.objectContaining({ code: "invalid-argument" }));
});

test.each(["", "a=b", "a\0b", "\ud800", "prefix\udfff"]) ("inspection rejects invalid environment key %j", key => {
  expect(() => readProcessCommand(process.pid, { environmentKeys: [key] })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
});

test("inspection rejects sparse environment key selections before native access", () => {
  expect(() => readProcessCommand(process.pid, { environmentKeys: new Array<string>(1) }))
    .toThrow(expect.objectContaining({ code: "invalid-argument" }));
});

test("invalid selection lengths fail before reading any element", () => {
  for (const length of [-1, NaN, Infinity, 0.5, 0x100000000, "0", Symbol()]) {
    const selection = new Proxy([], { get: (_, key) => {
      if (key === "length") return length;
      throw new Error("unexpected selection read");
    } });
    expect(() => readProcessCommand(process.pid, { environmentKeys: selection }))
      .toThrow(expect.objectContaining({ code: "invalid-argument" }));
    expect(() => listProcesses({ timeoutMs: 1000, pids: selection }))
      .toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
});

test.each([{ keys: [] as string[] }, { keys: ["SELECTED"] }])("inspection preserves a throwing iterator for $keys", ({ keys }) => {
  const cause = new Error("key iteration failed");
  keys[Symbol.iterator] = () => { throw cause; };
  const binding = vi.spyOn(native, "getNativeBinding");
  try {
    expect(() => readProcessCommand(process.pid, { environmentKeys: keys }))
      .toThrow(expect.objectContaining({ code: "operation-failed", cause }));
    expect(binding).not.toHaveBeenCalled();
  } finally { binding.mockRestore(); }
});

test("selection exceptions retain their cause without acquiring native error details", () => {
  const binding = vi.spyOn(native, "getNativeBinding");
  const callers = [
    (selection: never[]) => readProcessCommand(process.pid, { environmentKeys: selection }),
    (selection: never[]) => listProcesses({ timeoutMs: 1000, pids: selection }),
  ];
  try {
    for (const call of callers) {
      for (const cause of [undefined, Object.create(null), new Error("access-denied: visibility-policy"),
        new ProcSafeError("invalid-argument", "caller-supplied")]) {
        for (const site of ["length", "iterator", "next", "return"] as const) {
          const selection = new Proxy<never[]>([], { get: (target, key) => {
            if (key === "length") {
              if (site === "length") throw cause;
              return site === "return" ? 0 : 1;
            }
            if (key !== Symbol.iterator) return Reflect.get(target, key);
            if (site === "iterator") throw cause;
            return () => ({ next() { throw cause; }, return() { throw cause; } });
          } });
          expect(() => call(selection)).toThrow(expect.objectContaining({ code: "operation-failed", cause, details: undefined }));
        }
      }
    }
    expect(binding).not.toHaveBeenCalled();
  } finally { binding.mockRestore(); }
});

test("empty key selections validate iterator acquisition without consuming values", () => {
  const cause = new Error("next getter failed");
  const binding = vi.spyOn(native, "getNativeBinding");
  try {
    for (const [iterator, expected] of [
      [{ get next() { throw cause; } }, cause],
      [1, expect.any(TypeError)],
    ] as const) {
      const keys: string[] = [];
      Object.defineProperty(keys, Symbol.iterator, { value: () => iterator });
      expect(() => readProcessCommand(process.pid, { environmentKeys: keys }))
        .toThrow(expect.objectContaining({ code: "operation-failed", cause: expected }));
    }
    expect(binding).not.toHaveBeenCalled();
  } finally { binding.mockRestore(); }
});

test.runIf(process.env.PROC_SAFE_NATIVE === "require")("real command inspection and Worker boundary", () => {
  const output = execFileSync(process.execPath, ["scripts/inspect-proof.mjs"], { encoding: "utf8", timeout: 10_000 });
  console.log(output.trim());
  expect(JSON.parse(output)).toMatchObject({ platform: process.platform, arch: process.arch, passed: process.platform === "darwin" ? 7 : process.platform === "win32" ? 5 : process.platform === "linux" ? 13 : 1 });
  if (process.platform === "linux") expect(["verified", "allowed-cap-sys-ptrace"]).toContain(JSON.parse(output).denial);
});

test.runIf(process.env.PROC_SAFE_NATIVE === "require" && process.platform === "win32")("real x86 inspection fixture uses OS UCRT without a VC redistributable", () => {
  expect(verifyWindowsRuntime(readFileSync("target/inspect-child-x86.exe"), "x86", { dll: false })).toMatchObject({ cpu: "x86" });
});

test.each(["timeoutMs", "includeCommand", "pids", "environmentKeys"] as const)("inspection preserves a throwing %s getter", key => {
  const binding = vi.spyOn(native, "getNativeBinding");
  try {
    for (const cause of [new Error("option read failed"), Object.create(null), new Error("access-denied: visibility-policy")]) {
      const options = Object.defineProperty({ timeoutMs: 1000 }, key, { get() { throw cause; } });
      const invoke = key === "environmentKeys"
        ? () => readProcessCommand(process.pid, options as { environmentKeys?: readonly string[] })
        : () => listProcesses(options);
      expect(invoke).toThrow(expect.objectContaining({ code: "operation-failed", cause, details: undefined }));
    }
    expect(binding).not.toHaveBeenCalled();
  } finally { binding.mockRestore(); }
});

test("census rejects an invalid timeout before reading optional flags", () => {
  expect(() => listProcesses({ timeoutMs: 0, get includeCommand(): boolean { throw new Error("late getter"); } }))
    .toThrow(expect.objectContaining({ code: "invalid-argument" }));
});

test.each([0, -1, NaN, Infinity])("census rejects invalid timeout %s", timeoutMs => {
  expect(() => listProcesses({ timeoutMs })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
});

test.each([0, -1, 1.2, NaN, Infinity, 0x1_0000_0000])("census rejects invalid selected PID %s", pid => {
  expect(() => listProcesses({ timeoutMs: 1000, pids: [pid] })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
});

test("census rejects non-array and sparse PID selections", () => {
  for (const pids of ["123", null, {}, new Array(1)]) {
    // @ts-expect-error exercise JavaScript callers with malformed selections
    expect(() => listProcesses({ timeoutMs: 1000, pids })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
});

test("census supports Darwin and Windows", () => {
  if (["darwin", "win32"].includes(process.platform)) {
    if (process.env.PROC_SAFE_NATIVE === "require") {
      expect(listProcesses({ timeoutMs: 1000 }).some(row => row.pid === process.pid)).toBe(true);
    } else {
      expect(typeof listProcesses).toBe("function");
    }
  } else {
    expect(() => listProcesses({ timeoutMs: 1000 })).toThrow(expect.objectContaining({ code: "unsupported-platform" }));
  }
});

test.runIf(nativeDarwin)("real Darwin census and Worker boundaries", () => {
  const output = execFileSync(process.execPath, ["scripts/darwin-census-proof.mjs", join(censusDirectory!, "census-child")], { encoding: "utf8", timeout: 10_000 });
  expect(JSON.parse(output)).toMatchObject({ platform: "darwin", arch: process.arch, passed: 11, exiting: { stillExiting: true, state: 2 } });
});

test.runIf(process.env.PROC_SAFE_NATIVE === "require" && process.platform === "darwin")("Darwin census survives Seatbelt translation-query denial on main and Worker", () => {
  const output = execFileSync(process.execPath, ["scripts/check-darwin-seatbelt.mjs"], { encoding: "utf8", timeout: 10_000 });
  expect(JSON.parse(output)).toMatchObject({ platform: "darwin", arch: process.arch, passed: 2 });
});
