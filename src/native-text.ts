/** Strings passed through UTF-8 native interfaces must survive encoding unchanged. */
export function isNulFreeUnicode(value: unknown): value is string {
  return typeof value === "string" && !/[\0\p{Surrogate}]/u.test(value);
}
