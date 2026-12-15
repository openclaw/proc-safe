import { expect, test, vi } from "vitest";
import { assertLifetimeOpenDenied } from "../scripts/windows-pin-proof-assertions.mjs";
import { fromNativeError } from "../src/native-error.js";
import { ProcSafeError } from "../src/errors.js";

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
