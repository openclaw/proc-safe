import { afterEach, beforeEach, expect, test, vi } from "vitest";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../src/native.js", () => ({ getNativeBinding: () => ({ connectSystemd: connect }) }));
import { SystemdBus } from "../src/systemd.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => Object.defineProperty(process, "platform", { value: "linux", configurable: true }));
afterEach(() => Object.defineProperty(process, "platform", platform));

test.each(["connectPrivatePeer", "connectUserManager"] as const)("%s captures both authenticated fields once", async factory => {
  const pid = vi.fn().mockReturnValueOnce(73).mockReturnValue(74);
  const uid = vi.fn().mockReturnValueOnce(1001).mockReturnValue(1002);
  const close = vi.fn().mockResolvedValue(undefined);
  connect.mockResolvedValueOnce({ get peerPid() { return pid(); }, get peerUid() { return uid(); }, close });
  const bus = await SystemdBus[factory]("unix:path=/fixture", { timeoutMs: 1000 });
  expect(bus.peer).toEqual({ pid: 73, uid: 1001 });
  expect(Object.isFrozen(bus.peer)).toBe(true);
  expect(pid).toHaveBeenCalledTimes(1);
  expect(uid).toHaveBeenCalledTimes(1);
  await bus.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test("credential observation failures close the newly acquired connection", async () => {
  const close = vi.fn().mockResolvedValue(undefined);
  connect.mockResolvedValueOnce({ peerPid: 73, get peerUid() { throw new Error("access-denied: peer"); }, close });
  await expect(SystemdBus.connectPrivatePeer("unix:path=/fixture", { timeoutMs: 1000 })).rejects.toMatchObject({ code: "access-denied" });
  expect(close).toHaveBeenCalledTimes(1);
});

test("an out-of-range Linux peer PID closes the connection before reading its UID", async () => {
  const close = vi.fn().mockResolvedValue(undefined);
  const uid = vi.fn(() => 1001);
  connect.mockResolvedValueOnce({ peerPid: 0x80000000, get peerUid() { return uid(); }, close });
  await expect(SystemdBus.connectUserManager("unix:path=/fixture", { timeoutMs: 1000 })).rejects.toMatchObject({ code: "layout-mismatch" });
  expect(uid).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});
