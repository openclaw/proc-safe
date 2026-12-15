import { ProcSafeError } from "./errors.js";
import { requireNativeMethod } from "./native-binding.js";
import { fromNativeError } from "./native-error.js";
import { getNativeBinding, validatePid } from "./native.js";
import { readOption } from "./options.js";
import { walkProcessAncestry } from "./identity-ancestry.js";

export type ProcessIdentity = {
  readonly pid: number;
  readonly parentPid: number;
  /** Epoch microseconds. Linux estimates against the current wall clock; see docs/identity.md. */
  readonly startTimeMicros: number;
  readonly startTimeResolutionMicros: number;
  /** Stable, tick-quantized birth on Linux; prefer this field for PID-reuse comparisons. */
  readonly startTimeSinceBootMicros?: number;
  readonly exited: boolean;
};

export type ProcessAncestry = {
  readonly chain: readonly ProcessIdentity[];
  readonly complete: boolean;
  readonly stoppedBy: "root" | "missing-parent" | "recycled-parent" | "cycle" | "max-depth" | "through-pid" | "unreadable-parent";
};

function platformSupported(): boolean {
  return ["darwin", "linux", "win32", "freebsd"].includes(process.platform)
    && ["x64", "arm64"].includes(process.arch);
}

/** null means no process has this PID; retained exited processes still have an identity. */
export function readProcessIdentity(pid: number): ProcessIdentity | null {
  validatePid(pid);
  if (!platformSupported()) throw new ProcSafeError("unsupported-platform", "process identity is unsupported on this platform");
  const query = requireNativeMethod(getNativeBinding(), "readProcessIdentity", "native process identity is unavailable");
  try {
    const result = query(pid);
    return result === null ? null : Object.freeze(result);
  } catch (error) { throw fromNativeError(error); }
}

/** Self first; unknown parents end a partial chain, but an unknown starting identity throws. */
export function readProcessAncestry(pid: number, options?: { maxDepth?: number; throughPid?: number }): ProcessAncestry | null {
  if (typeof pid === "number" && pid <= 1) {
    throw new ProcSafeError("invalid-argument", "ancestry requires a PID greater than 1", { details: { reason: "init-process" } });
  }
  validatePid(pid);
  const maxDepth = readOption(options, "maxDepth") ?? 32;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) {
    throw new ProcSafeError("invalid-argument", "maxDepth must be a positive safe integer");
  }
  const throughPid = readOption(options, "throughPid");
  if (throughPid !== undefined) validatePid(throughPid);
  const self = readProcessIdentity(pid);
  return self === null ? null : walkProcessAncestry(self, maxDepth, throughPid, readProcessIdentity);
}

export function isSupported(): boolean {
  try { return platformSupported() && typeof getNativeBinding()?.readProcessIdentity === "function"; }
  catch { return false; }
}
