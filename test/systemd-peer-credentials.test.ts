import { afterEach, beforeEach, expect, test, vi } from "vitest";

const connect = vi.hoisted(() => vi.fn());
const binding = vi.hoisted(() => vi.fn(() => ({ connectSystemd: connect })));
vi.mock("../src/native.js", () => ({ getNativeBinding: binding }));
import { ProcSafeError } from "../src/errors.js";
import { SystemdBus, type SystemdArg } from "../src/systemd.js";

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

test("connection option getters cannot impersonate a peer credential failure", async () => {
  const cause = new ProcSafeError("access-denied", "peer mismatch", { details: { reason: "peer-uid-mismatch" } });
  binding.mockClear();
  for (const factory of ["connectPrivatePeer", "connectUserManager", "connectBroker", "connectMachineBroker"] as const) {
    await expect(SystemdBus[factory]("address", { get timeoutMs(): number { throw cause; } }))
      .rejects.toMatchObject({ code: "operation-failed", cause, details: undefined });
  }
  expect(binding).not.toHaveBeenCalled();
});

test("call option getters fail before submitting a property or method", async () => {
  const cause = Object.create(null);
  const getProperty = vi.fn(), call = vi.fn();
  connect.mockResolvedValueOnce({ getProperty, call, close: vi.fn().mockResolvedValue(undefined) });
  const bus = await SystemdBus.connectBroker("address", { timeoutMs: 1000 });
  const target = { path: "/sample", interface: "example.Sample", member: "Value" };
  try {
    for (const key of ["timeoutMs", "replyBudgetBytes"] as const) {
      const options = Object.defineProperty({ timeoutMs: 1000 }, key, { get() { throw cause; } });
      await expect(bus.call(target, [], options)).rejects.toMatchObject({ code: "operation-failed", cause });
      await expect(bus.getProperty(target, "s", options)).rejects.toMatchObject({ code: "operation-failed", cause });
    }
    expect(getProperty).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  } finally { await bus.close(); }
});

test("caller exceptions while reading the systemd target or arguments cannot claim a wire failure", async () => {
  const cause = new ProcSafeError("access-denied", "peer mismatch", { details: { reason: "peer-uid-mismatch" } });
  const fail = () => { throw cause; };
  const getProperty = vi.fn(), call = vi.fn();
  connect.mockResolvedValueOnce({ getProperty, call, close: vi.fn().mockResolvedValue(undefined) });
  const bus = await SystemdBus.connectBroker("address", { timeoutMs: 1000 });
  const target = { path: "/sample", interface: "example.Sample", member: "Value" };
  const options = { timeoutMs: 1000 };
  const expected = { code: "operation-failed", cause, details: undefined };
  try {
    for (const key of ["path", "interface", "member", "destination"]) {
      const broken = Object.defineProperty({ ...target }, key, { get: fail });
      await expect(bus.getProperty(broken, "s", options)).rejects.toMatchObject(expected);
      await expect(bus.call(broken, [], options)).rejects.toMatchObject(expected);
    }
    const arg = { type: "u" as const, value: 1 };
    const brokenArgs: SystemdArg[][] = [
      new Proxy([arg], { get: (a, k) => k === "length" ? fail() : Reflect.get(a, k) }),
      Object.defineProperty([arg], "0", { get: fail }),
      [Object.defineProperty({ ...arg }, "type", { get: fail })],
      [Object.defineProperty({ ...arg }, "value", { get: fail })],
    ];
    for (const args of brokenArgs) await expect(bus.call(target, args, options)).rejects.toMatchObject(expected);
    const revoked = Proxy.revocable([arg], {});
    revoked.revoke();
    await expect(bus.call(target, revoked.proxy, options)).rejects.toMatchObject({ code: "operation-failed", cause: expect.any(TypeError) });
    expect(getProperty).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  } finally { await bus.close(); }
});

test.each(["resolve", "reject", "throw"] as const)("reentrant disposal shares native close settlement (%s)", async mode => {
  const failure = new Error("operation-failed: close");
  let release!: () => void, refuse!: (cause: unknown) => void;
  const nativeClosed = new Promise<void>((resolve, reject) => { release = resolve; refuse = reject; });
  let bus: SystemdBus, nested: Promise<void> | undefined;
  const close = vi.fn(() => {
    nested = bus[Symbol.asyncDispose]();
    if (mode === "throw") throw failure;
    return nativeClosed;
  });
  connect.mockResolvedValueOnce({ close });
  bus = await SystemdBus.connectBroker("address", { timeoutMs: 1000 });
  const first = bus.close();
  expect(nested).toBe(first);
  expect(bus.close()).toBe(first);
  expect(close).toHaveBeenCalledTimes(1);
  if (mode !== "throw") {
    let settled = false;
    void first.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    if (mode === "reject") refuse(failure);
    else release();
  }
  if (mode === "resolve") await first;
  else await expect(first).rejects.toMatchObject({ code: "operation-failed", cause: failure });
});

test("credential observation failures close the newly acquired connection", async () => {
  const close = vi.fn().mockResolvedValue(undefined);
  connect.mockResolvedValueOnce({ peerPid: 73, get peerUid() { throw new Error("access-denied: peer"); }, close });
  await expect(SystemdBus.connectPrivatePeer("unix:path=/fixture", { timeoutMs: 1000 })).rejects.toMatchObject({ code: "access-denied" });
  expect(close).toHaveBeenCalledTimes(1);
});

test("failed connection cleanup preserves the peer error and both causes", async () => {
  const peer = new Error("access-denied: peer-uid-mismatch[1001,1002]");
  const cleanup = new Error("operation-failed: close");
  const closes = [vi.fn(async () => { throw cleanup; }), vi.fn(() => { throw cleanup; })];
  for (const close of closes) {
    connect.mockResolvedValueOnce({ peerPid: 73, get peerUid() { throw peer; }, close });
    const failure = SystemdBus.connectPrivatePeer("unix:path=/fixture", { timeoutMs: 1000 });
    await expect(failure).rejects.toMatchObject({
      code: "access-denied", message: peer.message,
      details: { reason: "peer-uid-mismatch", expectedUid: 1001, actualUid: 1002 },
      cause: expect.any(AggregateError),
    });
    const error = await failure.catch(e => e);
    expect(error.cause.errors[0]).toBe(peer);
    expect(error.cause.errors[1]).toBe(cleanup);
    expect(close).toHaveBeenCalledTimes(1);
  }
});

test("an out-of-range Linux peer PID closes the connection before reading its UID", async () => {
  const close = vi.fn().mockResolvedValue(undefined);
  const uid = vi.fn(() => 1001);
  connect.mockResolvedValueOnce({ peerPid: 0x80000000, get peerUid() { return uid(); }, close });
  await expect(SystemdBus.connectUserManager("unix:path=/fixture", { timeoutMs: 1000 })).rejects.toMatchObject({ code: "layout-mismatch" });
  expect(uid).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});
