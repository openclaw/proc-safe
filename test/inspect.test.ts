import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test, expect } from "vitest";
import { readProcessCommand, listProcesses } from "../src/inspect.js";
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

test("inspection preserves typed failure when a key iterator throws", () => {
  const cause = new Error("key iteration failed");
  const keys = ["SELECTED"];
  keys[Symbol.iterator] = () => { throw cause; };
  expect(() => readProcessCommand(process.pid, { environmentKeys: keys }))
    .toThrow(expect.objectContaining({ code: "operation-failed", cause }));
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
