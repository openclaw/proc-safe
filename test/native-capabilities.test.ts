import { afterEach, expect, test, vi } from "vitest";
import * as reaper from "../src/reaper.js";
import * as jobs from "../src/windows-job.js";

const getNativeBinding = vi.hoisted(() => vi.fn<() => Record<string, unknown>>());
vi.mock("../src/native.js", () => ({ getNativeBinding, validatePid: vi.fn() }));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const arch = Object.getOwnPropertyDescriptor(process, "arch")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  Object.defineProperty(process, "arch", arch);
  getNativeBinding.mockReset();
});

test.each([
  { platform: "linux", methods: ["becomeChildSubreaper", "isChildSubreaper", "inspectChildWaitState", "reapChild"],
    probe: reaper.isSupported, operation: reaper.isChildSubreaper },
  { platform: "win32", methods: ["createWindowsJob", "openWindowsJob", "openPinnedProcess", "isCurrentProcessInJob"],
    probe: jobs.isSupported, operation: jobs.isCurrentProcessInJob },
])("$platform requires callable native methods before advertising support or dispatching", row => {
  Object.defineProperty(process, "platform", { value: row.platform });
  Object.defineProperty(process, "arch", { value: "x64" });
  const method = vi.fn(() => true);
  const binding = Object.fromEntries(row.methods.map(name => [name, method]));
  getNativeBinding.mockReturnValue(binding);
  expect(row.probe()).toBe(true);
  for (const name of row.methods) {
    getNativeBinding.mockReturnValue({ ...binding, [name]: "unavailable" });
    expect(row.probe()).toBe(false);
    expect(row.operation).toThrow(expect.objectContaining({ code: "helper-unavailable" }));
  }
  expect(method).not.toHaveBeenCalled();
});

test("child exit collection checks its own native method", () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  getNativeBinding.mockReturnValue({ collectOwnedChildExit: true });
  expect(() => reaper.collectOwnedChildExit("all-owned")).toThrow(expect.objectContaining({ code: "helper-unavailable" }));
  const collectOwnedChildExit = vi.fn(() => ({ kind: "none" }));
  getNativeBinding.mockReturnValue({ collectOwnedChildExit });
  expect(reaper.collectOwnedChildExit("all-owned")).toEqual({ kind: "none" });
  expect(collectOwnedChildExit).toHaveBeenCalledWith(undefined);
});

test.each([
  { platform: "linux", name: "isChildSubreaper", operation: reaper.isChildSubreaper,
    peers: ["becomeChildSubreaper", "inspectChildWaitState", "reapChild"], answer: true, args: [] },
  { platform: "win32", name: "isCurrentProcessInJob", operation: jobs.isCurrentProcessInJob,
    peers: ["createWindowsJob", "openWindowsJob", "openPinnedProcess"], answer: true, args: [] },
  { platform: "linux", name: "collectOwnedChildExit", operation: () => reaper.collectOwnedChildExit(37),
    peers: [], answer: { kind: "reaped", pid: 37 }, args: [37] },
])("$name calls the method it checked with the original addon as receiver", row => {
  Object.defineProperty(process, "platform", { value: row.platform });
  Object.defineProperty(process, "arch", { value: "x64" });
  const binding = Object.fromEntries(row.peers.map(key => [key, vi.fn()]));
  const method = vi.fn(function (this: unknown) { expect(this).toBe(binding); return row.answer; });
  const read = vi.fn().mockReturnValueOnce(method).mockReturnValue(true);
  Object.defineProperty(binding, row.name, { get: read });
  getNativeBinding.mockReturnValue(binding);
  expect(row.operation()).toEqual(row.answer);
  expect(read).toHaveBeenCalledTimes(1);
  expect(method.mock.calls).toEqual([row.args]);
});
