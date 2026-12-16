import { ProcSafeError } from "./errors.js";

export function readInput<T>(label: string, read: () => T): T {
  try { return read(); }
  catch (cause) { throw new ProcSafeError("operation-failed", `failed to read ${label}`, { cause }); }
}

export function readOption<T, K extends keyof T>(options: T | undefined, key: K): T[K] | undefined {
  return readInput(`${String(key)} option`, () => options?.[key]);
}
