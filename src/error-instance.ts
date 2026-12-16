import type { ProcSafeError } from "./errors.js";

const instances = new WeakSet<object>();

export function registerProcSafeError(error: ProcSafeError): void { instances.add(error); }

export function isProcSafeError(value: unknown): value is ProcSafeError {
  return typeof value === "object" && value !== null && instances.has(value);
}
