import type { ProcSafeError } from "../../src/errors.js";

declare const error: ProcSafeError;

if ("details" in error) {
  // @ts-expect-error The property can be present with an undefined value.
  error.details["reason"];
}
if (error.details !== undefined) {
  const reason: unknown = error.details["reason"];
  void reason;
}
