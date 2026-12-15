import { expect, test } from "vitest";
import { assertLinuxTickBirth } from "../scripts/identity-proof-assertions.mjs";

test.each([
  [576460752305n, 100, 5764607523050000],
  [576460752311n, 1024, 562949953428710],
] as const)("checks the exact birth microsecond at %s ticks and %i Hz", (ticks, hz, micros) => {
  const identity = { startTimeSinceBootMicros: micros, startTimeResolutionMicros: 1_000_000 / hz };
  expect(() => assertLinuxTickBirth(identity, ticks, hz)).not.toThrow();
  const roundedEarly = Math.floor(Number(ticks) * 1_000_000 / hz);
  expect(roundedEarly).not.toBe(micros);
  expect(() => assertLinuxTickBirth({ ...identity, startTimeSinceBootMicros: roundedEarly }, ticks, hz)).toThrow();
});
