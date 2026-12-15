import { expect, test } from "vitest";
import { verifyGlibcFloor } from "../scripts/check-glibc-floor.mjs";

test("glibc floor admits historical symbol versions and the exact floor", () => {
  expect(verifyGlibcFloor("(GLIBC_2.2.5) open\n(GLIBC_2.17) clock_gettime\n(GLIBC_2.28) statx", "2.28"))
    .toEqual(["GLIBC_2.17", "GLIBC_2.2.5", "GLIBC_2.28"]);
});

test.each(["GLIBC_2.33", "GLIBC_2.34", "GLIBC_2.28.1", "GLIBC_3.0"])("rejects newer dependency %s", version => {
  expect(() => verifyGlibcFloor(`(GLIBC_2.17) open\n(${version}) pthread_create`, "2.28")).toThrow("exceeds");
});

test("compares each decimal glibc component exactly", () => {
  const floor = "2.9007199254740992";
  expect(verifyGlibcFloor("(GLIBC_2.9007199254740992.0) probe", floor)).toEqual(["GLIBC_2.9007199254740992.0"]);
  expect(() => verifyGlibcFloor("(GLIBC_2.9007199254740993) probe", floor)).toThrow("exceeds");
});

test.each(["GLIBC_2.28.", "GLIBC_2.28-vendor", "GLIBC_2.28)extra", "GLIBC_"])("checks the complete objdump version field %s", version => {
  const table = "0000 DF *UND*\t0000 (GLIBC_2.17) open\n0000 DF *UND*\t0000 (" + version + ") probe";
  expect(() => verifyGlibcFloor(table, "2.28")).toThrow("unsupported glibc version");
});

test.each(["", "GLIBC_PRIVATE", "GLIBC_ABI_DT_RELR"])("rejects missing or unrecognized glibc versions: %s", symbols => {
  expect(() => verifyGlibcFloor(symbols, "2.28")).toThrow();
});
