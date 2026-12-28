import { ProcSafeError } from "./errors.js";
import { readInput } from "./options.js";
import type { ProcessIdentity } from "./identity.js";
import type { DarwinCoalition } from "./darwin.js";
import type { PageCacheResidency } from "./diagnostics.js";
import type { ChildExit, ChildWaitState, CollectedChildExit } from "./reaper.js";
import type { ProcessSnapshot } from "./inspect.js";
import type { SystemdValue } from "./systemd.js";

export interface NativeSystemdBus {
  readonly peerPid?: number;
  readonly peerUid?: number;
  getProperty(destination: string | undefined, path: string, iface: string, member: string, signature: string, timeoutMs: number, budget: number): Promise<SystemdValue>;
  call(destination: string | undefined, path: string, iface: string, member: string, args: { type: string; value: string }[], timeoutMs: number, budget: number): Promise<SystemdValue>;
  close(): Promise<void>;
}

export interface NativeJob {
  assignCurrent(): void;
  assign(process: NativePinnedProcess): void;
  spawn(executable: string, commandLine: string, cwd: string | undefined, environment: string[] | undefined, pipeStdin: boolean): NativeJobChild;
  processIds(): number[];
  snapshotMembers(): NativeJobMemberSnapshot;
  accounting(): { activeProcesses: number; totalProcesses: number; terminatedProcesses: number };
  terminate(exitCode: number): void;
  retain(): void;
  close(): void;
}
export interface NativeJobMemberSnapshot {
  settled(): boolean;
  close(): void;
}
export interface NativeJobChild {
  readonly pid: number;
  readStdout(maxBytes: number): Buffer | null;
  readStderr(maxBytes: number): Buffer | null;
  writeStdin(bytes: Buffer): number | null;
  closeStdin(): void;
  exitCode(): number | null;
  close(): void;
}
export interface NativePinnedProcess {
  readonly identity: ProcessIdentity;
  readonly imagePath: string;
  readonly access: "observe" | "lifetime-owner" | "job-member";
  bindLifetime(allowBreakaway?: boolean): void;
  close(): void;
}

export interface NativeCommand {
  executable: string;
  argv: string[];
  commandLine?: string;
  cwd?: string;
  environment: { key: string; value: string }[];
}

export interface NativeBinding {
  readCurrentAppContainerSid?(): string | null;
  readProcessIdentity?(pid: number): ProcessIdentity | null;
  readProcessCoalition?(pid: number): DarwinCoalition | null;
  samplePageCacheResidency?(fd: number, maxPages: number): PageCacheResidency;
  installKillGroupSeccompFilter?(): void;
  spawnRawWithoutConsole?(executable: string, args: string[], cwd?: string): number;
  hasConsoleWindow?(): boolean;
  becomeChildSubreaper?(): void;
  isChildSubreaper?(): boolean;
  inspectChildWaitState?(pid?: number): ChildWaitState;
  reapChild?(pid: number): ChildExit | null;
  collectOwnedChildExit?(pid?: number): CollectedChildExit;
  childObservationSupported?(): boolean;
  systemdSupported?(): boolean;
  connectSystemd?(mode: string, address: string, timeoutMs: number): Promise<NativeSystemdBus>;
  inspectSupported?(): boolean;
  readProcessCommand?(pid: number, environmentKeys: string[]): NativeCommand | null;
  listProcesses?(timeoutMs: number, includeCommand: boolean, pids?: number[]): {
    pid: number;
    parentPid?: number;
    processGroupId?: number;
    state?: ProcessSnapshot["state"];
    owner: ProcessSnapshot["owner"];
    identity?: ProcessIdentity;
    command?: NativeCommand;
  }[];
  createWindowsJob?(name: string | undefined, killOnJobClose: boolean, allowBreakaway?: boolean): NativeJob;
  openWindowsJob?(name: string): NativeJob | null;
  openPinnedProcess?(pid: number, imagePath: string | undefined, startTimeMicros: number | undefined, access: string): NativePinnedProcess | null;
  isCurrentProcessInJob?(): boolean;
}

/** Capture the checked method once and preserve the addon receiver. */
export function requireNativeMethod<K extends keyof NativeBinding>(
  native: NativeBinding | undefined, name: K, unavailable: string, read = () => native?.[name],
): Required<NativeBinding>[K] {
  const method = readInput(`native method ${name}`, read);
  if (typeof method !== "function") throw new ProcSafeError("helper-unavailable", unavailable);
  return ((...args: unknown[]) => Reflect.apply(method, native, args)) as Required<NativeBinding>[K];
}

export function requireNativeMethods<K extends keyof NativeBinding>(
  native: NativeBinding | undefined, names: readonly K[], unavailable: string,
): Required<Pick<NativeBinding, K>> {
  return Object.fromEntries(names.map(name => [name, requireNativeMethod(native, name, unavailable)])) as Required<Pick<NativeBinding, K>>;
}
