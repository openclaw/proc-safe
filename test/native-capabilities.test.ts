import { afterEach, expect, test, vi } from "vitest";
import * as reaper from "../src/reaper.js";
import * as jobs from "../src/windows-job.js";
import { readProcessIdentity } from "../src/identity.js";
import { listProcesses, readProcessCommand } from "../src/inspect.js";
import { readProcessCoalition } from "../src/darwin.js";
import { readCurrentAppContainerSid } from "../src/windows-token.js";
import { SystemdBus } from "../src/systemd.js";
import { hasConsoleWindow, installKillGroupSeccompFilter, spawnRawWithoutConsole } from "../src/test-support.js";
import { samplePageCacheResidency } from "../src/diagnostics.js";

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

const operations = [
  { platform: "linux", name: "connectSystemd", call: async () => {
    const bus = await SystemdBus.connectBroker("unix:path=/fixture", { timeoutMs: 2000 });
    await bus.close();
  }, native: { close: async () => {} }, result: undefined },
  { platform: "win32", name: "readCurrentAppContainerSid", call: readCurrentAppContainerSid, native: null, result: null },
  { platform: "linux", name: "installKillGroupSeccompFilter", call: installKillGroupSeccompFilter, native: undefined, result: undefined },
  { platform: "win32", name: "spawnRawWithoutConsole", call: () => spawnRawWithoutConsole({ executable: "fixture.exe" }),
    native: 42, result: { pid: 42 } },
  { platform: "win32", name: "hasConsoleWindow", call: hasConsoleWindow, native: false, result: false },
  { platform: "linux", name: "readProcessIdentity", call: () => readProcessIdentity(42), native: null, result: null },
  { platform: "linux", name: "readProcessCommand", call: () => readProcessCommand(42), native: null, result: null },
  { platform: "darwin", name: "listProcesses", call: () => listProcesses({ timeoutMs: 2000 }), native: [], result: [] },
  { platform: "darwin", name: "readProcessCoalition", call: () => readProcessCoalition(42), native: null, result: null },
  { platform: "linux", name: "samplePageCacheResidency", call: () => samplePageCacheResidency(3, { maxPages: 5 }),
    native: { pageSize: 4096, sampledPages: 1, residentPages: 0 }, result: { pageSize: 4096, sampledPages: 1, residentPages: 0 } },
];

test.each(operations)("$name checks the observed method and invokes it with the addon receiver", async row => {
  Object.defineProperty(process, "platform", { value: row.platform });
  Object.defineProperty(process, "arch", { value: "x64" });
  getNativeBinding.mockReturnValue({ [row.name]: true });
  await expect(async () => row.call()).rejects.toMatchObject({ code: "helper-unavailable" });
  const cause = Object.create(null);
  getNativeBinding.mockReturnValue(Object.defineProperty({}, row.name, { get() { throw cause; } }));
  await expect(async () => row.call()).rejects.toMatchObject({ code: "operation-failed", cause });
  const binding = {};
  const method = vi.fn(function (this: unknown) { expect(this).toBe(binding); return row.native; });
  const getter = vi.fn().mockReturnValueOnce(method);
  Object.defineProperty(binding, row.name, { get: getter });
  getNativeBinding.mockReturnValue(binding);
  expect(await row.call()).toEqual(row.result);
  expect(getter).toHaveBeenCalledTimes(1);
  expect(method).toHaveBeenCalledTimes(1);
});
