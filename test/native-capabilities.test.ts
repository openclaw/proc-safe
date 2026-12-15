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
