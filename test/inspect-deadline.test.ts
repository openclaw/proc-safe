import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { listProcesses } from "../src/inspect.js";

const { census } = vi.hoisted(() => ({ census: vi.fn() }));
vi.mock("../src/native.js", () => ({ getNativeBinding: () => ({ listProcesses: census }) }));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => Object.defineProperty(process, "platform", { value: "darwin" }));
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  census.mockReset();
});

test.each([
  [1001, 1_000_999_999n, false],
  [1001, 1_001_000_000n, true],
  [0.125, 125_000n, true],
  [0.1, 100_000n, false],
  [0.1, 100_001n, true],
  [Number.MIN_VALUE, 0n, false],
  [Number.MIN_VALUE, 1n, true],
  [Number.MAX_VALUE, 1_001_000_000n, false],
] as const)("checks a %s ms census deadline after %s ns of row conversion", (timeoutMs, elapsed, expired) => {
  const start = 119_639_407n;
  let now = start;
  vi.spyOn(process.hrtime, "bigint").mockImplementation(() => now);
  census.mockReturnValue([{ owner: "unknown", get pid() { now += elapsed; return 42; } }]);
  const run = () => listProcesses({ timeoutMs });
  if (expired) expect(run).toThrow(expect.objectContaining({ code: "timeout" }));
  else expect(run()).toEqual([{ pid: 42, owner: "unknown" }]);
  expect(census).toHaveBeenCalledOnce();
});
