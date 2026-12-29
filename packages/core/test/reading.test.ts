import { describe, expect, it } from "vitest";
import { mayExist, readingOf } from "../src/reading.ts";

describe("読み取りの結果", () => {
  const failure = new Error("作り物の失敗");

  it.each([
    ["値がある", async () => 0, { kind: "found", value: 0 }, true],
    ["null（無い）", async () => null, { kind: "none" }, false],
    ["undefined（無い）", async () => undefined, { kind: "none" }, false],
    ["読み取りの失敗（読めない）", async () => { throw failure; }, { kind: "unreadable", error: failure }, true],
  ])("%s を見分ける", async (_name, read, expected, exists) => {
    const reading = await readingOf<number>(read);
    expect(reading).toEqual(expected);
    expect(mayExist(reading)).toBe(exists);
  });
});
