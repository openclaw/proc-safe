import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { isUint8Array } from "node:util/types";
import { ProcSafeError } from "./errors.js";
import type { ProcessIdentity } from "./identity.js";
import { requireNativeMethods, type NativeJob, type NativeJobChild, type NativeJobMemberSnapshot, type NativePinnedProcess } from "./native-binding.js";
import { fromNativeError } from "./native-error.js";
import { isNulFreeUnicode } from "./native-text.js";
import { readInput, readOption } from "./options.js";
import { getNativeBinding, validatePid } from "./native.js";

export type WindowsJobSpawnOptions = {
  readonly executable: string;
  readonly commandLine: string;
  readonly stdin?: "null" | "pipe";
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
};

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const key = Symbol();
const jobs = new WeakMap<WindowsJob, NativeJob>();
const children = new WeakMap<WindowsJobChild, NativeJobChild>();
const snapshots = new WeakMap<WindowsJobMemberSnapshot, NativeJobMemberSnapshot>();
const pinned = new WeakMap<PinnedProcess, NativePinnedProcess>();
let createChild: (native: NativeJobChild) => WindowsJobChild;
let createSnapshot: (native: NativeJobMemberSnapshot) => WindowsJobMemberSnapshot;
function call<T>(fn: () => T): T {
  try { return fn(); } catch (error) { throw fromNativeError(error); }
}
function stdinByteLength(bytes: Buffer): number {
  if (isUint8Array(bytes)) {
    try {
      if (Buffer.isBuffer(bytes)) return Reflect.get(typedArrayPrototype, "byteLength", bytes);
    } catch {
      // A proxy in the view's prototype chain can throw during the Buffer check.
    }
  }
  return 0;
}
function binding() {
  if (process.platform !== "win32" || !["arm64", "x64"].includes(process.arch)) {
    throw new ProcSafeError("unsupported-platform", "Windows jobs require Windows x64 or arm64");
  }
  return requireNativeMethods(getNativeBinding(),
    ["createWindowsJob", "openWindowsJob", "openPinnedProcess", "isCurrentProcessInJob"], "native Windows jobs are unavailable");
}
function nativeOwner<T extends object, N>(map: WeakMap<T, N>, value: T): N {
  const native = map.get(value);
  if (!native) throw new ProcSafeError("invalid-argument", "resource is closed or is not an owned resource");
  return native;
}
function closeOwner<T extends object, N extends { close(): void }>(map: WeakMap<T, N>, value: T): void {
  const resource = map.get(value);
  if (!resource) return;
  map.delete(value);
  call(() => resource.close());
}
function text(value: string, label: string, empty = false): string {
  if (typeof value !== "string" || (!empty && value.length === 0) || value.includes("\0")) {
    throw new ProcSafeError("invalid-argument", `${label} must be a ${empty ? "" : "nonempty "}string without NUL`);
  }
  return value;
}
function nativeText(value: unknown, label: string, empty = false): string {
  if (!isNulFreeUnicode(value) || (!empty && value.length === 0)) {
    throw new ProcSafeError("invalid-argument", `${label} must be a ${empty ? "" : "nonempty "}well-formed Unicode string without NUL`);
  }
  return value;
}
function readAllowBreakaway(options?: { allowBreakaway?: boolean }): boolean {
  const allow = readOption(options, "allowBreakaway") ?? false;
  if (typeof allow !== "boolean") throw new ProcSafeError("invalid-argument", "allowBreakaway must be boolean");
  return allow;
}
function uint(value: number, label: string, min = 0): number {
  if (!Number.isInteger(value) || value < min || value > 0xffffffff) {
    throw new ProcSafeError("invalid-argument", `${label} must be an unsigned 32-bit integer${min ? " greater than zero" : ""}`);
  }
  return value;
}

export class WindowsJob implements Disposable {
  private constructor(native: NativeJob, token: symbol) {
    if (token !== key) throw new ProcSafeError("invalid-argument", "use WindowsJob.create or WindowsJob.open");
    jobs.set(this, native);
    Object.freeze(this);
  }
  static create(options?: { name?: string; killOnJobClose?: boolean; allowBreakaway?: boolean }): WindowsJob {
    const native = binding();
    const name = readOption(options, "name");
    if (name !== undefined) nativeText(name, "name");
    const kill = readOption(options, "killOnJobClose") ?? true;
    if (typeof kill !== "boolean") throw new ProcSafeError("invalid-argument", "killOnJobClose must be boolean");
    const allowBreakaway = readAllowBreakaway(options);
    return new WindowsJob(call(() => native.createWindowsJob(name, kill, allowBreakaway)), key);
  }
  static open(name: string): WindowsJob | null {
    const native = binding();
    nativeText(name, "name");
    const resource = call(() => native.openWindowsJob(name));
    return resource === null ? null : new WindowsJob(resource, key);
  }
  assignCurrentProcess(): void { call(() => nativeOwner(jobs, this).assignCurrent()); }
  assignProcess(target: PinnedProcess): void { call(() => nativeOwner(jobs, this).assign(nativeOwner(pinned, target))); }
  spawn(options: WindowsJobSpawnOptions): WindowsJobChild {
    const job = nativeOwner(jobs, this);
    const executable = nativeText(readOption(options, "executable"), "executable");
    const commandLine = nativeText(readOption(options, "commandLine"), "commandLine");
    const stdin = readOption(options, "stdin");
    if (stdin !== undefined && stdin !== "null" && stdin !== "pipe") {
      throw new ProcSafeError("invalid-argument", "stdin must be null or pipe");
    }
    const cwd = readOption(options, "cwd");
    if (cwd !== undefined) nativeText(cwd, "cwd");
    const env = readOption(options, "env");
    let environment: string[] | undefined;
    if (env !== undefined) {
      const entries = new Map<string, string>();
      if (env === null || (typeof env !== "object" && typeof env !== "function")) throw new ProcSafeError("invalid-argument", "env must be an object");
      for (const [name, value] of readInput("job environment", () => Object.entries(env))) {
        nativeText(name, "environment name");
        nativeText(value, "environment value", true);
        const folded = name.toUpperCase();
        if (name.includes("=") || entries.has(folded)) {
          throw new ProcSafeError("invalid-argument", "environment names must be unique ignoring case and contain no equals sign");
        }
        entries.set(folded, `${name}=${value}`);
      }
      environment = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([, entry]) => entry);
    }
    return createChild(call(() => job.spawn(executable, commandLine, cwd, environment, stdin === "pipe")));
  }
  processIds(): number[] { return call(() => nativeOwner(jobs, this).processIds()); }
  /** Capture while the intended members are present, before any owner starts Job termination. */
  snapshotMembers(): WindowsJobMemberSnapshot {
    return createSnapshot(call(() => nativeOwner(jobs, this).snapshotMembers()));
  }
  accounting(): { readonly activeProcesses: number; readonly totalProcesses: number; readonly terminatedProcesses: number } {
    return Object.freeze(call(() => nativeOwner(jobs, this).accounting()));
  }
  terminate(exitCode: number): void { uint(exitCode, "exitCode"); call(() => nativeOwner(jobs, this).terminate(exitCode)); }
  close(): void { closeOwner(jobs, this); }
  [Symbol.dispose](): void { this.close(); }
}

export class WindowsJobMemberSnapshot implements Disposable {
  private constructor(native: NativeJobMemberSnapshot, token: symbol) {
    if (token !== key) throw new ProcSafeError("invalid-argument", "snapshots are created by WindowsJob.snapshotMembers");
    snapshots.set(this, native); Object.freeze(this);
  }
  static { createSnapshot = native => new WindowsJobMemberSnapshot(native, key); }
  settled(): boolean { return call(() => nativeOwner(snapshots, this).settled()); }
  close(): void { closeOwner(snapshots, this); }
  [Symbol.dispose](): void { this.close(); }
}

export class WindowsJobChild implements Disposable {
  private constructor(native: NativeJobChild, token: symbol) {
    if (token !== key) throw new ProcSafeError("invalid-argument", "children are created by WindowsJob.spawn");
    children.set(this, native); Object.freeze(this);
  }
  static { createChild = native => new WindowsJobChild(native, key); }
  get pid(): number { return call(() => nativeOwner(children, this).pid); }
  readStdout(maxBytes: number): Buffer | null { uint(maxBytes, "maxBytes", 1); return call(() => nativeOwner(children, this).readStdout(maxBytes)); }
  readStderr(maxBytes: number): Buffer | null { uint(maxBytes, "maxBytes", 1); return call(() => nativeOwner(children, this).readStderr(maxBytes)); }
  /** A positive result has already released that prefix; acceptance is not consumption. */
  writeStdin(bytes: Buffer): number | null {
    const length = stdinByteLength(bytes);
    if (length === 0 || length > 0xffffffff) {
      throw new ProcSafeError("invalid-argument", "stdin bytes must be a nonempty Buffer with unsigned 32-bit length");
    }
    return call(() => nativeOwner(children, this).writeStdin(bytes));
  }
  closeStdin(): void { call(() => nativeOwner(children, this).closeStdin()); }
  exitCode(): number | null { return call(() => nativeOwner(children, this).exitCode()); }
  close(): void { closeOwner(children, this); }
  [Symbol.dispose](): void { this.close(); }
}

function validatePinOptions(value: unknown, label: string): void {
  if (value !== undefined && (value === null || (typeof value !== "object" && typeof value !== "function"))) {
    throw new ProcSafeError("invalid-argument", `${label} must be an object`);
  }
}

export class PinnedProcess implements Disposable {
  private constructor(native: NativePinnedProcess, token: symbol) {
    if (token !== key) throw new ProcSafeError("invalid-argument", "use PinnedProcess.open");
    pinned.set(this, native); Object.freeze(this);
  }
  static open(pid: number, options?: { expect?: { imagePath?: string; startTimeMicros?: number }; access?: "observe" | "lifetime-owner" | "job-member" }): PinnedProcess | null {
    const native = binding();
    validatePid(pid);
    validatePinOptions(options, "pin options");
    if (options !== undefined && readInput("pin option names", () => "imagePath" in options || "startTimeMicros" in options)) {
      throw new ProcSafeError("invalid-argument", "pin identity expectations belong in options.expect");
    }
    const expect = readOption(options, "expect");
    validatePinOptions(expect, "pin expectations");
    const requestedAccess = readOption(options, "access");
    const access = requestedAccess === undefined ? "observe" : requestedAccess;
    if (access !== "observe" && access !== "lifetime-owner" && access !== "job-member") {
      throw new ProcSafeError("invalid-argument", "access must be observe, lifetime-owner, or job-member");
    }
    const imagePath = readOption(expect, "imagePath");
    if (imagePath !== undefined) nativeText(imagePath, "imagePath");
    const startTimeMicros = readOption(expect, "startTimeMicros");
    if (startTimeMicros !== undefined && (!Number.isSafeInteger(startTimeMicros) || startTimeMicros < 0)) {
      throw new ProcSafeError("invalid-argument", "startTimeMicros must be a nonnegative safe integer");
    }
    const resource = call(() => native.openPinnedProcess(pid, imagePath, startTimeMicros, access));
    return resource === null ? null : new PinnedProcess(resource, key);
  }
  get identity(): ProcessIdentity { return Object.freeze(call(() => nativeOwner(pinned, this).identity)); }
  get imagePath(): string { return call(() => nativeOwner(pinned, this).imagePath); }
  get access(): "observe" | "lifetime-owner" | "job-member" { return call(() => nativeOwner(pinned, this).access); }
  close(): void { closeOwner(pinned, this); }
  [Symbol.dispose](): void { this.close(); }
}

export function isCurrentProcessInJob(): boolean { return call(() => binding().isCurrentProcessInJob()); }
/** Assign the current process and consume the owner, retaining its handle until OS process exit. */
export function retainCurrentProcessJobUntilExit(job: WindowsJob): void {
  call(() => nativeOwner(jobs, job).retain());
  jobs.delete(job);
}
/** The verified owner receives the only handle to a fresh job containing this process. */
export function bindCurrentProcessLifetimeTo(owner: PinnedProcess, options?: { allowBreakaway?: boolean }): void {
  const allowBreakaway = readAllowBreakaway(options);
  call(() => nativeOwner(pinned, owner).bindLifetime(allowBreakaway));
}
export function isSupported(): boolean { try { binding(); return true; } catch { return false; } }

export type WindowsProcessSpawnOptions = SpawnOptions & { readonly breakawayFromJob?: boolean };

/**
 * A native launcher preserves stdio while the payload explicitly leaves containing Jobs.
 * The returned PID and kill/abort target the launcher; callers own payload settlement.
 * JSON IPC is preserved, but Node sendHandle targets the launcher and is unsupported.
 */
export function spawnWindowsProcess(command: string, args: readonly string[], options: WindowsProcessSpawnOptions = {}): ChildProcess {
  const { breakawayFromJob, spawnOptions } = readInput("Windows process spawn options", () => {
    const { breakawayFromJob = false, ...spawnOptions } = options;
    return { breakawayFromJob, spawnOptions };
  });
  if (typeof breakawayFromJob !== "boolean") throw new ProcSafeError("invalid-argument", "breakawayFromJob must be boolean");
  if (!breakawayFromJob) return spawn(command, [...args], spawnOptions);
  binding();
  text(command, "command");
  // A single leading separator still resolves against the launcher's current drive.
  if (!path.win32.isAbsolute(command) || path.win32.parse(command).root.length <= 1) {
    throw new ProcSafeError("invalid-argument", "breakaway spawning requires a fully qualified executable path");
  }
  const payloadArgs: string[] = [];
  for (const arg of args) payloadArgs.push(text(arg, "argument", true));
  if (spawnOptions.shell) throw new ProcSafeError("invalid-argument", "breakaway spawning does not support a shell");
  const argv0 = text(spawnOptions.argv0 ?? command, "argv0", true);
  const verbatim = spawnOptions.windowsVerbatimArguments ?? false;
  if (typeof verbatim !== "boolean") throw new ProcSafeError("invalid-argument", "windowsVerbatimArguments must be boolean");
  const require = createRequire(import.meta.url);
  const nativePackage = require.resolve(`@openclaw/proc-safe-win32-${process.arch}-msvc`);
  const launcher = path.join(path.dirname(nativePackage), "proc-safe-spawn.exe");
  // Node supplies all pipes and its CRT descriptor table to the native launcher.
  // The payload inherits them unchanged, including the existing JSON IPC channel.
  return spawn(launcher, [verbatim ? "verbatim" : "quoted", argv0, command, ...payloadArgs], {
    ...spawnOptions,
    argv0: undefined,
    windowsVerbatimArguments: false,
  });
}
