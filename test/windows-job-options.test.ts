import { afterEach, assert, expect, test, vi } from "vitest";

const { createWindowsJob, openWindowsJob, openPinnedProcess, spawnJobChild } = vi.hoisted(() => ({
  createWindowsJob: vi.fn(),
  openWindowsJob: vi.fn(() => null),
  openPinnedProcess: vi.fn<() => { bindLifetime: () => void } | null>(() => null),
  spawnJobChild: vi.fn(() => ({})),
}));
vi.mock("../src/native.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/native.js")>(),
  getNativeBinding: () => ({
    createWindowsJob: (...args: unknown[]) => { createWindowsJob(...args); return { spawn: spawnJobChild }; }, openWindowsJob, openPinnedProcess, isCurrentProcessInJob: vi.fn(),
  }),
}));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
vi.mock("node:module", async importOriginal => ({
  ...await importOriginal<typeof import("node:module")>(),
  createRequire: () => ({ resolve: () => "package/index.js" }),
}));
import { spawn } from "node:child_process";
import { bindCurrentProcessLifetimeTo, PinnedProcess, spawnWindowsProcess, WindowsJob } from "../src/windows-job.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => Object.defineProperty(process, "platform", platform));

test("job creation preserves the cause of a failing option before acquiring a job", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  createWindowsJob.mockClear();
  for (const key of ["name", "killOnJobClose", "allowBreakaway"]) {
    const cause = new Error("access-denied: caller exception");
    const read = vi.fn(() => { throw cause; });
    const options = Object.defineProperty({}, key, { get: read });
    expect(() => WindowsJob.create(options)).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
    expect(read).toHaveBeenCalledTimes(1);
  }
  expect(createWindowsJob).not.toHaveBeenCalled();
});

test("lifetime binding preserves a throwing breakaway option before transferring ownership", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const bindLifetime = vi.fn();
  openPinnedProcess.mockReturnValueOnce({ bindLifetime });
  const owner = PinnedProcess.open(21, { access: "lifetime-owner" });
  assert.ok(owner);
  const cause = new Error("access-denied: caller exception");
  const read = vi.fn(() => { throw cause; });
  const options = Object.defineProperty({}, "allowBreakaway", { get: read });
  expect(() => bindCurrentProcessLifetimeTo(owner, options)).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
  expect(read).toHaveBeenCalledTimes(1);
  expect(bindLifetime).not.toHaveBeenCalled();
});

test("job creation uses the first observed job name", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const name = vi.fn().mockReturnValueOnce("expected").mockReturnValue("other");
  WindowsJob.create({ get name() { return name(); } });
  expect(createWindowsJob).toHaveBeenLastCalledWith("expected", true, false);
  expect(name).toHaveBeenCalledTimes(1);
});

test("native job strings preserve scalar values and reject unpaired surrogates before acquisition", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const job = WindowsJob.create();
  vi.clearAllMocks();
  for (const value of ["bad\ud800", "bad\udfff"]) {
    const invalid = expect.objectContaining({ code: "invalid-argument" });
    expect(() => WindowsJob.create({ name: value })).toThrow(invalid);
    expect(() => WindowsJob.open(value)).toThrow(invalid);
    expect(() => PinnedProcess.open(21, { expect: { imagePath: value } })).toThrow(invalid);
    const launch = { executable: "app.exe", commandLine: "app.exe" };
    for (const field of ["executable", "commandLine", "cwd"]) {
      expect(() => job.spawn({ ...launch, [field]: value })).toThrow(invalid);
    }
    expect(() => job.spawn({ ...launch, env: { [value]: "x" } })).toThrow(invalid);
    expect(() => job.spawn({ ...launch, env: { K: value } })).toThrow(invalid);
  }
  for (const native of [createWindowsJob, openWindowsJob, openPinnedProcess, spawnJobChild]) {
    expect(native).not.toHaveBeenCalled();
  }
  const text = "a\ufffd\u{1f98a}";
  WindowsJob.create({ name: text });
  WindowsJob.open(text);
  PinnedProcess.open(21, { expect: { imagePath: text } });
  job.spawn({ executable: text, commandLine: text, cwd: text, env: { [text]: text } });
  expect(createWindowsJob).toHaveBeenCalledWith(text, true, false);
  expect(openWindowsJob).toHaveBeenCalledWith(text);
  expect(openPinnedProcess).toHaveBeenCalledWith(21, text, undefined, "observe");
  expect(spawnJobChild).toHaveBeenCalledWith(text, text, text, [text + "=" + text], false);
});

test("misplaced pin expectations cannot silently open an unchecked PID", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  openPinnedProcess.mockClear();
  const inherited = Object.create({ imagePath: "expected.exe" });
  for (const options of [
    { imagePath: "expected.exe" }, { startTimeMicros: 0 }, inherited,
    Object.assign(() => {}, { imagePath: "expected.exe" }),
    { expect: { imagePath: "nested.exe" }, startTimeMicros: 2 },
  ]) {
    expect(() => PinnedProcess.open(21, options)).toThrow(expect.objectContaining({
      code: "invalid-argument", message: expect.stringContaining("options.expect"),
    }));
  }
  for (const options of [null, 0, "expected.exe"]) {
    // @ts-expect-error JavaScript callers can supply a malformed options object
    expect(() => PinnedProcess.open(21, options)).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
  const cause = new Error("cannot inspect pin option names");
  expect(() => PinnedProcess.open(21, new Proxy({}, { has() { throw cause; } })))
    .toThrow(expect.objectContaining({ code: "operation-failed", cause }));
  expect(openPinnedProcess).not.toHaveBeenCalled();
});

test("pins accept structural option objects with nested expectations", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const nested = { expect: { imagePath: "expected.exe", startTimeMicros: 12 } };
  for (const options of [Object.assign(() => {}, nested), Object.assign([], nested)]) {
    openPinnedProcess.mockClear();
    PinnedProcess.open(21, options);
    expect(openPinnedProcess).toHaveBeenCalledWith(21, "expected.exe", 12, "observe");
  }
});

test("pins reject malformed nested expectations and access before acquisition", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  openPinnedProcess.mockClear();
  const later = vi.fn();
  for (const value of [null, "expected.exe", 12, true, Symbol("image")]) {
    // @ts-expect-error JavaScript callers can supply a malformed expectation
    expect(() => PinnedProcess.open(21, { expect: value, get access() { later(); return "observe" as const; } }))
      .toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
  // @ts-expect-error null is not a pin access mode
  expect(() => PinnedProcess.open(21, { access: null })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  expect(later).not.toHaveBeenCalled();
  expect(openPinnedProcess).not.toHaveBeenCalled();
});

test("pins preserve the cause when an option getter fails", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  openPinnedProcess.mockClear();
  const cause = new Error("access-denied: caller exception");
  const fail = (): never => { throw cause; };
  for (const options of [
    { get expect() { return fail(); } }, { get access() { return fail(); } },
    { expect: { get imagePath() { return fail(); } } }, { expect: { get startTimeMicros() { return fail(); } } },
  ]) {
    expect(() => PinnedProcess.open(21, options))
      .toThrow(expect.objectContaining({ code: "operation-failed", cause }));
  }
  expect(openPinnedProcess).not.toHaveBeenCalled();
});

test("Job creation rejects nonboolean breakaway permission", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  // @ts-expect-error runtime validation for JavaScript callers
  expect(() => WindowsJob.create({ allowBreakaway: "yes" })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
});

test("process spawn preserves failures while copying caller options", () => {
  vi.mocked(spawn).mockClear();
  const cause = new Error("access-denied: caller exception");
  for (const key of ["breakawayFromJob", "cwd", Symbol("option")]) {
    const get = vi.fn(() => { throw cause; });
    const options = Object.defineProperty({}, key, { enumerable: true, get });
    expect(() => spawnWindowsProcess("unused", [], options)).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
    expect(get).toHaveBeenCalledTimes(1);
  }
  const proxy = new Proxy({ breakawayFromJob: true }, { ownKeys() { throw cause; } });
  expect(() => spawnWindowsProcess("unused", [], proxy)).toThrow(expect.objectContaining({ code: "operation-failed", cause }));
  expect(spawn).not.toHaveBeenCalled();
});

test("breakaway refuses shell execution and unsupported platforms", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  expect(() => spawnWindowsProcess("C:\\node.exe", [], { breakawayFromJob: true, shell: true })).toThrow(expect.objectContaining({ code: "invalid-argument", message: expect.stringContaining("shell") }));
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  expect(() => spawnWindowsProcess("node", [], { breakawayFromJob: true })).toThrow(expect.objectContaining({ code: "unsupported-platform" }));
});

test("breakaway requires an executable path independent of the current drive", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.mocked(spawn).mockClear();
  for (const command of ["tool.exe", "D:apps\\tool.exe", "\\apps\\tool.exe", "/apps/tool.exe", "\\\\server"]) {
    expect(() => spawnWindowsProcess(command, [], { breakawayFromJob: true }))
      .toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
  expect(spawn).not.toHaveBeenCalled();
  for (const command of ["D:\\apps\\tool.exe", "D:/apps/tool.exe", "\\\\server\\share\\tool.exe",
    "\\\\?\\D:\\apps\\tool.exe", "\\\\?\\UNC\\server\\share\\tool.exe"]) {
    spawnWindowsProcess(command, [], { breakawayFromJob: true });
    expect(spawn).toHaveBeenLastCalledWith(expect.any(String), ["quoted", command, command], expect.any(Object));
  }
});

test("breakaway validates the payload options that the launcher replaces", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.mocked(spawn).mockClear();
  const command = "C:\\node.exe";
  const toString = vi.fn(() => "alias");
  for (const options of [{ argv0: { toString } }, { argv0: "bad\0name" },
    { windowsVerbatimArguments: "false" }, { windowsVerbatimArguments: 0 }]) {
    // @ts-expect-error JavaScript callers can supply invalid spawn options
    expect(() => spawnWindowsProcess(command, [], { breakawayFromJob: true, ...options }))
      .toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
  expect(toString).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  spawnWindowsProcess(command, [], { breakawayFromJob: true, argv0: "", windowsVerbatimArguments: true });
  expect(spawn).toHaveBeenLastCalledWith(expect.any(String), ["verbatim", "", command],
    expect.objectContaining({ windowsVerbatimArguments: false }));
});

test("breakaway launches the arguments seen during validation", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  let reads = 0;
  const args = ["initial"];
  Object.defineProperty(args, 0, { get() { return ++reads === 1 ? "expected" : "other"; } });
  const command = "C:\\node.exe";
  spawnWindowsProcess(command, args, { breakawayFromJob: true });
  expect(spawn).toHaveBeenLastCalledWith(expect.any(String), ["quoted", command, command, "expected"], expect.any(Object));
  expect(reads).toBe(1);
});

test("pins forward each validated identity expectation exactly once", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const image = vi.fn().mockReturnValueOnce("expected.exe").mockReturnValue(undefined);
  const birth = vi.fn().mockReturnValueOnce(123).mockReturnValue(undefined);
  PinnedProcess.open(21, { expect: {
    get imagePath() { return image(); },
    get startTimeMicros() { return birth(); },
  } });
  expect(openPinnedProcess).toHaveBeenCalledWith(21, "expected.exe", 123, "observe");
  expect(image).toHaveBeenCalledTimes(1);
  expect(birth).toHaveBeenCalledTimes(1);
});

test("a failing job spawn option or environment enumeration stops before native creation", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const job = WindowsJob.create();
  spawnJobChild.mockClear();
  const cause = new Error("access-denied: caller exception");
  const fail = (): never => { throw cause; };
  const options = { executable: "node.exe", commandLine: "node.exe" };
  const expected = expect.objectContaining({ code: "operation-failed", cause });
  for (const key of ["executable", "commandLine", "stdin", "cwd", "env"]) {
    const read = vi.fn(fail);
    expect(() => job.spawn(Object.defineProperty({ ...options }, key, { get: read }))).toThrow(expected);
    expect(read).toHaveBeenCalledTimes(1);
  }
  for (const env of [{ get HOME() { return fail(); } }, new Proxy({}, { ownKeys: fail }), new Proxy(() => {}, { ownKeys: fail })]) {
    expect(() => job.spawn({ ...options, env })).toThrow(expected);
  }
  for (const env of [null, false, "ABC"]) {
    // @ts-expect-error JavaScript callers can supply a non-record environment.
    expect(() => job.spawn({ ...options, env })).toThrow(expect.objectContaining({ code: "invalid-argument" }));
  }
  expect(spawnJobChild).not.toHaveBeenCalled();
  const callable = Object.assign(() => {}, { PATH: "X" });
  // @ts-expect-error JavaScript can use own enumerable fields on a callable environment.
  job.spawn({ ...options, env: callable });
  expect(spawnJobChild).toHaveBeenCalledWith("node.exe", "node.exe", undefined, ["PATH=X"], false);
});

test("Windows jobs spawn with the executable, command and handles selected during validation", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const executable = vi.fn().mockReturnValueOnce("expected.exe").mockReturnValue("other.exe");
  const commandLine = vi.fn().mockReturnValueOnce("expected.exe arg").mockReturnValue("other.exe");
  const input = vi.fn().mockReturnValueOnce("pipe").mockReturnValue("null");
  const directory = vi.fn().mockReturnValueOnce("work").mockReturnValue("other");
  const environment = vi.fn().mockReturnValueOnce({ SELECTED: "first" }).mockReturnValue({ OTHER: "second" });
  WindowsJob.create().spawn({
    get executable() { return executable(); }, get commandLine() { return commandLine(); },
    get stdin() { return input(); }, get cwd() { return directory(); }, get env() { return environment(); },
  });
  expect(spawnJobChild).toHaveBeenCalledWith("expected.exe", "expected.exe arg", "work", ["SELECTED=first"], true);
  for (const getter of [executable, commandLine, input, directory, environment]) expect(getter).toHaveBeenCalledTimes(1);
});

test("Windows job environment blocks order entries by name", () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  WindowsJob.create().spawn({ executable: "app.exe", commandLine: "app.exe", env: {
    A1: "first", a: "includes=equals", A0: "last",
  } });
  expect(spawnJobChild).toHaveBeenCalledWith("app.exe", "app.exe", undefined,
    ["a=includes=equals", "A0=last", "A1=first"], false);
});
