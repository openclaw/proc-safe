import { ProcSafeError } from "./errors.js";
import { isNulFreeUnicode } from "./native-text.js";
import { fromNativeError } from "./native-error.js";
import { getNativeBinding, isValidPid, validatePid } from "./native.js";
import type { ProcessIdentity } from "./identity.js";
import type { NativeBinding } from "./native-binding.js";

export type ProcessCommand = {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly commandLine?: string;
  readonly cwd?: string;
  readonly environment: Readonly<Record<string, string>>;
};

export type ProcessState = "running" | "sleeping" | "stopped" | "zombie" | "idle" | "unknown";

export type ProcessSnapshot = {
  readonly pid: number;
  readonly parentPid?: number;
  readonly identity?: ProcessIdentity;
  readonly owner: "same" | "different" | "unknown";
  readonly command?: ProcessCommand;
  readonly processGroupId?: number;
  readonly state?: ProcessState;
};

function commandResult(result: NonNullable<ReturnType<NonNullable<NativeBinding["readProcessCommand"]>>>): ProcessCommand {
  return Object.freeze({
    executable: result.executable,
    argv: Object.freeze(result.argv),
    ...(result.commandLine === undefined ? {} : { commandLine: result.commandLine }),
    ...(result.cwd === undefined ? {} : { cwd: result.cwd }),
    environment: Object.freeze(Object.fromEntries(result.environment.map(entry => [entry.key, entry.value]))),
  });
}

function censusSupported(): boolean {
  return ["darwin", "win32"].includes(process.platform) && ["x64", "arm64"].includes(process.arch);
}

function commandSupported(): boolean {
  return censusSupported() || process.platform === "linux" && ["x64", "arm64"].includes(process.arch);
}

function readOption<T, K extends keyof T>(options: T | undefined, key: K): T[K] | undefined {
  try { return options?.[key]; }
  catch (cause) { throw new ProcSafeError("operation-failed", `failed to read ${String(key)} option`, { cause }); }
}

function selectedValues<T>(values: readonly T[], label: string, valid: (value: T) => boolean, invalidValue: string): T[] {
  let validationError: ProcSafeError | undefined;
  function reject(message: string): never {
    validationError = new ProcSafeError("invalid-argument", message);
    throw validationError;
  }
  try {
    if (!Array.isArray(values)) reject(`${label} must be an array`);
    const count = values.length;
    if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) {
      reject(`invalid ${label} length`);
    }
    if (count === 0) {
      // Acquire and close the iterator without consuming an unselected value.
      const [] = values;
      return [];
    }
    const selected = new Set<T>();
    let consumed = 0;
    for (const value of values) {
      if (!valid(value)) reject(invalidValue);
      selected.add(value);
      if (++consumed === count) break;
    }
    return [...selected];
  } catch (cause) {
    if (validationError && cause === validationError) throw validationError;
    throw new ProcSafeError("operation-failed", `failed to read ${label} selection`, { cause });
  }
}

/** Exact command observation; only explicitly named environment keys leave native code. */
export function readProcessCommand(pid: number, options?: { environmentKeys?: readonly string[] }): ProcessCommand | null {
  validatePid(pid);
  try {
    const requestedKeys = readOption(options, "environmentKeys") ?? [];
    const keys = selectedValues(requestedKeys, "environmentKeys",
      key => isNulFreeUnicode(key) && key.length > 0 && !key.includes("="),
      "environmentKeys must contain well-formed nonempty names without NUL or equals");
    if (!commandSupported()) throw new ProcSafeError("unsupported-platform", "process command inspection requires Darwin, Linux or Windows");
    const query = getNativeBinding()?.readProcessCommand;
    if (!query) throw new ProcSafeError("helper-unavailable", "native process command inspection is unavailable");
    const result = query(pid, keys);
    if (result === null) return null;
    return commandResult(result);
  } catch (error) { throw fromNativeError(error); }
}

// Convert positive finite binary64 milliseconds to the first elapsed nanosecond
// at or beyond the deadline. Multiplying a fractional Number first can round down.
function censusTimeoutNanos(ms: number): bigint {
  if (Number.isInteger(ms)) return BigInt(ms) * 1_000_000n;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, ms);
  const bits = view.getBigUint64(0);
  const exponent = Number(bits >> 52n);
  const fraction = bits & ((1n << 52n) - 1n);
  const significand = exponent === 0 ? fraction : fraction + (1n << 52n);
  // Every noninteger binary64 has a negative power-of-two exponent.
  const denominator = 1n << BigInt(1075 - Math.max(1, exponent));
  return (significand * 1_000_000n + denominator - 1n) / denominator;
}

/** Complete Darwin or Windows PID census; unreadable facts remain explicitly unknown. */
export function listProcesses(options: { timeoutMs: number; includeCommand?: boolean; pids?: readonly number[] }): ProcessSnapshot[] {
  const start = process.hrtime.bigint();
  try {
    const timeoutMs = readOption(options, "timeoutMs");
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new ProcSafeError("invalid-argument", "timeoutMs must be positive and finite");
    }
    const timeoutNanos = censusTimeoutNanos(timeoutMs);
    const includeCommand = readOption(options, "includeCommand");
    if (includeCommand !== undefined && typeof includeCommand !== "boolean") {
      throw new ProcSafeError("invalid-argument", "includeCommand must be boolean");
    }
    const requested = readOption(options, "pids");
    const pids = requested === undefined ? undefined : selectedValues(requested, "pids", isValidPid, "pid must be a positive platform PID");
    if (!censusSupported()) {
      throw new ProcSafeError("unsupported-platform", "process census requires Darwin or Windows");
    }
    const query = getNativeBinding()?.listProcesses;
    if (!query) throw new ProcSafeError("helper-unavailable", "native process census is unavailable");
    const rows = query(timeoutMs, includeCommand ?? false, pids).map(row => Object.freeze({
      pid: row.pid,
      owner: row.owner,
      ...(row.parentPid === undefined ? {} : { parentPid: row.parentPid }),
      ...(row.processGroupId === undefined ? {} : { processGroupId: row.processGroupId }),
      ...(row.state === undefined ? {} : { state: row.state }),
      ...(row.identity === undefined ? {} : { identity: Object.freeze(row.identity) }),
      ...(row.command === undefined ? {} : { command: commandResult(row.command) }),
    }));
    if (process.hrtime.bigint() - start >= timeoutNanos) throw new ProcSafeError("timeout", "process census exceeded timeoutMs");
    return rows;
  } catch (error) { throw fromNativeError(error); }
}

export function isSupported(): boolean {
  try {
    if (!commandSupported()) return false;
    const binding = getNativeBinding();
    return typeof binding?.readProcessCommand === "function"
      && (!censusSupported() || typeof binding.listProcesses === "function")
      && binding.inspectSupported?.() === true;
  } catch { return false; }
}
