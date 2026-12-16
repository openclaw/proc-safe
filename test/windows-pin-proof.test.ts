import { Writable } from "node:stream";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { assertLifetimeOpenDenied, releaseRetainedFixture } from "../scripts/windows-pin-proof-assertions.mjs";
import { fromNativeError } from "../src/native-error.js";
import { ProcSafeError } from "../src/errors.js";

test("a failed pin close still releases the helper and waits for its exit", async () => {
  const failure = new Error("pin close failed");
  const writes: string[] = [];
  const input = new Writable({ write(bytes, _, callback) { writes.push(bytes.toString()); callback(); } });
  let exited!: (status: [number, null]) => void;
  const closed = new Promise(resolve => { exited = resolve; });
  const result = releaseRetainedFixture({ close() { throw failure; } }, input, closed);
  expect(writes).toEqual(["release\n"]);
  let settled = false;
  const observed = result.catch(error => { settled = true; return error; });
  await Promise.resolve();
  expect(settled).toBe(false);
  exited([0, null]);
  expect(await observed).toBe(failure);
});

test("a synchronous release failure closes the helper input before awaiting exit", async () => {
  const failure = new Error("cannot send release");
  const input = new Writable();
  vi.spyOn(input, "end").mockImplementation(() => { throw failure; });
  const closed = once(input, "close").then(() => [0, null]);
  await expect(releaseRetainedFixture(undefined, input, closed)).rejects.toBe(failure);
  expect(input.destroyed).toBe(true);
});

test("the retained fixture reports distinct cleanup failures in order", async () => {
  const causes = [new Error("pin"), new Error("input"), new Error("helper")];
  const input = new Writable({ write(_, _encoding, callback) { setImmediate(() => callback(causes[1])); } });
  const result = releaseRetainedFixture({ close() { throw causes[0]; } }, input, Promise.reject(causes[2]));
  await expect(result).rejects.toMatchObject({ name: "AggregateError", errors: causes });
});

test("the denied pin proof requires OpenProcess to reject the lifetime-owner access", () => {
  const open = vi.fn(() => { throw fromNativeError(new Error("access-denied: OpenProcess failed (Win32 5)")); });
  expect(() => assertLifetimeOpenDenied(open, 42, ProcSafeError)).not.toThrow();
  expect(open.mock.calls).toEqual([[42, "lifetime-owner"]]);
});

test.each(["OpenThreadToken(existing)", "ImpersonateSelf", "OpenThreadToken", "LookupPrivilegeValueW",
  "AdjustTokenPrivileges", "PrivilegeCheck", "QueryFullProcessImageNameW", "RevertToSelf"])(
  "the denied pin proof rejects an access denial from %s", stage => {
    const open = () => { throw fromNativeError(new Error(`access-denied: ${stage} failed (Win32 5)`)); };
    expect(() => assertLifetimeOpenDenied(open, 42, ProcSafeError)).toThrow();
  });

test("the denied pin proof rejects absence and closes an unexpectedly opened pin", () => {
  expect(() => assertLifetimeOpenDenied(() => null, 42, ProcSafeError)).toThrow();
  const close = vi.fn();
  expect(() => assertLifetimeOpenDenied(() => ({ process: { close } }), 42, ProcSafeError)).toThrow();
  expect(close).toHaveBeenCalledTimes(1);
});
