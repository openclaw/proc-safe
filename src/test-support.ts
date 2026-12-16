import { ProcSafeError } from "./errors.js";
import { requireNativeMethod } from "./native-binding.js";
import { fromNativeError } from "./native-error.js";
import { getNativeBinding } from "./native.js";
import { isNulFreeUnicode } from "./native-text.js";
import { readInput, readOption } from "./options.js";

function requirePlatform(platform: NodeJS.Platform): void {
  if (process.platform !== platform) throw new ProcSafeError("unsupported-platform", `test fixture requires ${platform}`);
}

/** Irreversible calling-thread filter. Only use inside a disposable fixture process. */
export function installKillGroupSeccompFilter(): void {
  requirePlatform("linux");
  const install = requireNativeMethod(getNativeBinding(), "installKillGroupSeccompFilter", "native seccomp fixture is unavailable");
  try { install(); }
  catch (error) { throw fromNativeError(error); }
}

/** Windows test fixture: no inherited handles, console window, or libuv child ownership. */
export function spawnRawWithoutConsole(options: {
  executable: string;
  args?: readonly string[];
  cwd?: string;
}): { readonly pid: number } {
  const executable = readOption(options, "executable");
  if (!isNulFreeUnicode(executable) || !executable) throw new ProcSafeError("invalid-argument", "invalid fixture executable");
  const requested = readOption(options, "args");
  const args: string[] = [];
  if (requested !== undefined) {
    if (!readInput("fixture argument array", () => Array.isArray(requested))) throw new ProcSafeError("invalid-argument", "fixture args must be an array");
    const count = readInput("fixture argument count", () => requested.length);
    if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) {
      throw new ProcSafeError("invalid-argument", "invalid fixture argument count");
    }
    for (let index = 0; index < count; index++) {
      const value = readInput("fixture argument", () => requested[index]);
      if (!isNulFreeUnicode(value)) throw new ProcSafeError("invalid-argument", "invalid fixture argument");
      args.push(value);
    }
  }
  const cwd = readOption(options, "cwd");
  if (cwd !== undefined && (!isNulFreeUnicode(cwd) || !cwd)) throw new ProcSafeError("invalid-argument", "invalid fixture cwd");
  requirePlatform("win32");
  const spawn = requireNativeMethod(getNativeBinding(), "spawnRawWithoutConsole", "native detached-spawn fixture is unavailable");
  try { return Object.freeze({ pid: spawn(executable, args, cwd) }); }
  catch (error) { throw fromNativeError(error); }
}

export function hasConsoleWindow(): boolean {
  requirePlatform("win32");
  const query = requireNativeMethod(getNativeBinding(), "hasConsoleWindow", "native console fixture is unavailable");
  try { return query(); }
  catch (error) { throw fromNativeError(error); }
}

export function isSupported(): boolean {
  try {
    const binding = (process.platform === "linux" || process.platform === "win32") ? getNativeBinding() : undefined;
    return process.platform === "linux" ? typeof binding?.installKillGroupSeccompFilter === "function"
      : process.platform === "win32" && typeof binding?.spawnRawWithoutConsole === "function" && typeof binding.hasConsoleWindow === "function";
  } catch { return false; }
}
