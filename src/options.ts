import { ProcSafeError } from "./errors.js";

export function readOption<T, K extends keyof T>(options: T | undefined, key: K): T[K] | undefined {
  try { return options?.[key]; }
  catch (cause) { throw new ProcSafeError("operation-failed", `failed to read ${String(key)} option`, { cause }); }
}
