import { ProcSafeError } from "./errors.js";
import { requireNativeMethod } from "./native-binding.js";
import { fromNativeError } from "./native-error.js";
import { getNativeBinding } from "./native.js";
import { readOption } from "./options.js";

export type PageCacheResidency = {
  readonly pageSize: number;
  readonly sampledPages: number;
  readonly residentPages: number;
};

/** Sample file pages without faulting them in. Keep effective write permission throughout the call. */
export function samplePageCacheResidency(fd: number, options: { maxPages: number }): PageCacheResidency {
  if (!Number.isInteger(fd) || fd < 0 || fd > 0x7fffffff) {
    throw new ProcSafeError("invalid-argument", "fd must be a nonnegative file descriptor");
  }
  const maxPages = readOption(options, "maxPages");
  if (maxPages === undefined || !Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new ProcSafeError("invalid-argument", "maxPages must be a positive safe integer");
  }
  if (process.platform !== "linux") throw new ProcSafeError("unsupported-platform", "page-cache sampling requires Linux");
  const sample = requireNativeMethod(getNativeBinding(), "samplePageCacheResidency", "native page-cache sampling is unavailable");
  try { return Object.freeze(sample(fd, maxPages)); }
  catch (error) { throw fromNativeError(error); }
}

export function isSupported(): boolean {
  try { return process.platform === "linux" && typeof getNativeBinding()?.samplePageCacheResidency === "function"; }
  catch { return false; }
}
