import { expect, it } from "vitest";
import { stableReadsTo } from "../src/stable-reads.ts";

it("stable がまだ無い間は、どの形も制限しない", () => {
  for (const env of [{}, { STABLE_DATA_READS_TO: "" }]) expect(Number.MAX_SAFE_INTEGER <= stableReadsTo(env)).toBe(true);
});

it("今の stable が読める番号の上限を返す", () => {
  expect(stableReadsTo({ STABLE_DATA_READS_TO: "12" })).toBe(12);
});

it.each(["0", "-1", "1.5", "abc", " 3"])("番号でない値（%j）は、制限なしとみなさずに投げる", (value) => {
  expect(() => stableReadsTo({ STABLE_DATA_READS_TO: value })).toThrow(/STABLE_DATA_READS_TO/);
});
