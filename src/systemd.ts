import { ProcSafeError } from "./errors.js";
import { readInput, readOption } from "./options.js";
import { fromNativeError } from "./native-error.js";
import { isNulFreeUnicode } from "./native-text.js";
import { getNativeBinding } from "./native.js";
import { requireNativeMethod, type NativeSystemdBus } from "./native-binding.js";

export type SystemdPeer = { readonly pid: number; readonly uid: number };
export type SystemdConnectOptions = { readonly timeoutMs: number };
export type SystemdCallOptions = { readonly timeoutMs: number; readonly replyBudgetBytes?: number };
type ScalarSignature = "s" | "o" | "u" | "i" | "t" | "b";
type StructSignature = "(sb)" | "(sus)" | "(sasbttttuii)";
export type SystemdSignature = ScalarSignature | StructSignature | `a${ScalarSignature | StructSignature}`;
type SignatureValues = {
  s: string;
  o: string;
  u: number;
  i: number;
  t: bigint;
  b: boolean;
  "(sb)": readonly [string, boolean];
  "(sus)": readonly [string, number, string];
  "(sasbttttuii)": readonly [string, readonly string[], boolean, bigint, bigint, bigint, bigint, number, number, number];
};
/** The decoded property value for a supported D-Bus signature. */
export type SystemdValueFor<Signature extends SystemdSignature> =
  Signature extends keyof SignatureValues ? SignatureValues[Signature]
    : Signature extends `a${infer ElementSignature extends keyof SignatureValues}` ? readonly SignatureValues[ElementSignature][]
      : never;
type Scalar = string | number | bigint | boolean;
type Struct = readonly [string, boolean] | readonly [string, number, string]
  | readonly [string, readonly string[], boolean, bigint, bigint, bigint, bigint, number, number, number];
type Element = Scalar | Struct | readonly Scalar[] | readonly Struct[];
/** Properties return their value; method calls return a zero- or one-element reply tuple. */
export type SystemdValue = Element | readonly [] | readonly [Element];
export type SystemdArg =
  | { readonly type: "s" | "o"; readonly value: string }
  | { readonly type: "u" | "i"; readonly value: number }
  | { readonly type: "t"; readonly value: bigint }
  | { readonly type: "b"; readonly value: boolean };
export type SystemdTarget = {
  /** Required for brokers; omitted for a direct manager peer. */
  readonly destination?: string;
  readonly path: string;
  readonly interface: string;
  readonly member: string;
};

const constructorKey = Symbol("systemd owner");
function invalid(message: string): never { throw new ProcSafeError("invalid-argument", message); }
function text(value: string, name: string): string {
  if (!isNulFreeUnicode(value) || value.length === 0) invalid(`${name} must be a nonempty NUL-free Unicode string`);
  return value;
}
function peerCredential(value: number | undefined, min: number, max: number): number {
  if (value === undefined || !Number.isInteger(value) || value < min || value > max) {
    throw new ProcSafeError("layout-mismatch", "native systemd peer credentials are incomplete");
  }
  return value;
}
function validateTimeout(value: SystemdConnectOptions): number {
  const timeoutMs = readOption(value, "timeoutMs");
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) invalid("timeoutMs must be finite and positive");
  return timeoutMs;
}
function validateOptions(value: SystemdCallOptions) {
  const timeoutMs = validateTimeout(value);
  const budget = readOption(value, "replyBudgetBytes") ?? 1024 * 1024;
  if (!Number.isSafeInteger(budget) || budget < 1) invalid("replyBudgetBytes must be a positive safe integer");
  return { timeoutMs, budget };
}
function validateTarget(value: SystemdTarget) {
  if (!value) invalid("target is required");
  const path = text(readInput("systemd target path", () => value.path), "path");
  const iface = text(readInput("systemd target interface", () => value.interface), "interface");
  const member = text(readInput("systemd target member", () => value.member), "member");
  const destination = readInput("systemd target destination", () => value.destination);
  if (destination !== undefined) text(destination, "destination");
  return [destination, path, iface, member] as const;
}
const scalarSignatures = new Set<string>(["s", "o", "u", "i", "t", "b"]);
const signatures = new Set<string>([...scalarSignatures, "(sb)", "(sus)", "(sasbttttuii)"].flatMap(s => [s, `a${s}`]));

export interface AuthenticatedSystemdBus extends SystemdBus { readonly peer: SystemdPeer }

/** A single native-owned sd-bus connection. Calls run in submission order. */
export class SystemdBus implements AsyncDisposable {
  readonly #native: NativeSystemdBus;
  readonly #closed = Promise.withResolvers<void>();
  #closing = false;
  private constructor(key: symbol, native: NativeSystemdBus) {
    if (key !== constructorKey) invalid("use a SystemdBus connection factory");
    this.#native = native;
  }

  static async #connect(mode: string, address: string, options: SystemdConnectOptions): Promise<SystemdBus> {
    const timeoutMs = validateTimeout(options);
    text(address, mode === "machine" ? "machine" : "address");
    if (process.platform !== "linux") throw new ProcSafeError("unsupported-platform", "systemd is supported only on Linux");
    const connect = requireNativeMethod(getNativeBinding(), "connectSystemd", "native systemd support is unavailable");
    try {
      const native = await connect(mode, address, timeoutMs);
      try {
        const bus = new SystemdBus(constructorKey, native);
        if (mode === "private" || mode === "user") {
          const pid = peerCredential(native.peerPid, 1, 0x7fffffff);
          const uid = peerCredential(native.peerUid, 0, 0xfffffffe);
          Object.defineProperty(bus, "peer", { value: Object.freeze({ pid, uid }), enumerable: true });
        }
        Object.freeze(bus);
        return bus;
      } catch (error) {
        try { await native.close(); }
        catch (closeError) {
          const setup = fromNativeError(error);
          throw new ProcSafeError(setup.code, setup.message, {
            details: setup.details,
            cause: new AggregateError([error, closeError], "systemd connection setup and cleanup failed"),
          });
        }
        throw error;
      }
    } catch (error) { throw fromNativeError(error); }
  }

  /** Direct private user-manager socket, authenticated just like the existing private-peer route. */
  static async connectUserManager(address: string, options: SystemdConnectOptions): Promise<AuthenticatedSystemdBus> {
    return await this.#connect("user", address, options) as AuthenticatedSystemdBus;
  }
  static async connectBroker(address: string, options: SystemdConnectOptions): Promise<SystemdBus> {
    return await this.#connect("broker", address, options);
  }
  static async connectMachineBroker(machine: string, options: SystemdConnectOptions): Promise<SystemdBus> {
    return await this.#connect("machine", machine, options);
  }
  static async connectPrivatePeer(address: string, options: SystemdConnectOptions): Promise<AuthenticatedSystemdBus> {
    return await this.#connect("private", address, options) as AuthenticatedSystemdBus;
  }

  getProperty<Signature extends SystemdSignature>(target: SystemdTarget, signature: Signature, options: SystemdCallOptions): Promise<SystemdValueFor<Signature>>;
  async getProperty(target: SystemdTarget, signature: SystemdSignature, options: SystemdCallOptions): Promise<SystemdValue> {
    const { timeoutMs, budget } = validateOptions(options);
    const address = validateTarget(target);
    if (!signatures.has(signature)) invalid("unsupported property signature");
    if (this.#closing) throw new ProcSafeError("operation-failed", "systemd connection is closed");
    try { return await this.#native.getProperty(...address, signature, timeoutMs, budget); }
    catch (error) { throw fromNativeError(error); }
  }

  async call(target: SystemdTarget, args: readonly SystemdArg[], options: SystemdCallOptions): Promise<SystemdValue> {
    const { timeoutMs, budget } = validateOptions(options);
    const address = validateTarget(target);
    if (!readInput("systemd arguments", () => Array.isArray(args))) invalid("args must be an array");
    const encoded = [];
    const count = readInput("systemd argument count", () => args.length);
    if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) invalid("invalid systemd argument count");
    for (let index = 0; index < count; index++) {
      const arg = readInput("systemd argument", () => args[index]);
      if (!arg) invalid("invalid systemd argument");
      const type = readInput("systemd argument type", () => arg.type);
      if (!scalarSignatures.has(type)) invalid("unsupported argument type");
      const value = readInput("systemd argument value", () => arg.value);
      switch (type) {
        case "s": case "o":
          if (!isNulFreeUnicode(value)) invalid("string argument must be well-formed Unicode without NUL");
          break;
        case "u": case "i":
          if (typeof value !== "number" || !Number.isInteger(value) || value < (type === "u" ? 0 : -0x80000000) || value > (type === "u" ? 0xffffffff : 0x7fffffff)) invalid("integer argument is outside its wire range");
          break;
        case "t":
          if (typeof value !== "bigint" || value < 0n || value > 0xffffffffffffffffn) invalid("t argument must be an unsigned 64-bit bigint");
          break;
        case "b": if (typeof value !== "boolean") invalid("b argument must be boolean"); break;
      }
      encoded.push({ type, value: String(value) });
    }
    if (this.#closing) throw new ProcSafeError("operation-failed", "systemd connection is closed");
    try { return await this.#native.call(...address, encoded, timeoutMs, budget); }
    catch (error) { throw fromNativeError(error); }
  }

  close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = true;
      const { resolve, reject } = this.#closed;
      try { this.#native.close().then(resolve, error => reject(fromNativeError(error))); }
      catch (error) { reject(fromNativeError(error)); }
    }
    return this.#closed.promise;
  }
  [Symbol.asyncDispose](): Promise<void> { return this.close(); }
}

export function isSupported(): boolean {
  try {
    if (process.platform !== "linux") return false;
    const native = getNativeBinding();
    return typeof native?.connectSystemd === "function" && native.systemdSupported?.() === true;
  }
  catch { return false; }
}
