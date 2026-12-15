import { expect, test } from "vitest";
import { walkProcessAncestry } from "../src/identity-ancestry.js";

const child = { pid: 42, parentPid: 33, startTimeMicros: 1000, startTimeSinceBootMicros: 100,
  startTimeResolutionMicros: 10000, exited: false };
const parent = { ...child, pid: 33, parentPid: 1 };

test.each(["reparented", "new-birth", "missing", "denied", "stable"] as const)(
  "Linux rechecks a same-tick parent edge when the child is %s", state => {
    const reads: number[] = [];
    const result = walkProcessAncestry(child, 2, 33, pid => {
      reads.push(pid);
      if (pid === 33) return parent;
      if (state === "denied") throw new Error("denied");
      if (state === "missing") return null;
      if (state === "reparented") return { ...child, parentPid: 1 };
      if (state === "new-birth") return { ...child, startTimeSinceBootMicros: 110 };
      return { ...child, startTimeMicros: 1010 };
    }, "linux");
    expect(reads).toEqual([33, 42]);
    expect(result.chain).toEqual(state === "stable" ? [child, parent] : [child]);
    expect(result.stoppedBy).toBe(state === "stable" ? "through-pid" : "unreadable-parent");
    expect(result.complete).toBe(state === "stable");
  },
);
