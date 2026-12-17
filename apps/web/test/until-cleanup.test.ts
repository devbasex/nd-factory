import { describe, expect, it } from "vitest";
import { untilCleanup } from "../src/screens/shared/until-cleanup.ts";

describe("untilCleanup", () => {
  const watch = (reading: Promise<string>) => {
    const seen: string[] = [];
    const cleanup = untilCleanup(reading, (value) => seen.push(value), () => seen.push("失敗"));
    return { seen, cleanup };
  };

  it("片付ける前に届いた値と失敗を渡す", async () => {
    const read = watch(Promise.resolve("値"));
    const broken = watch(Promise.reject(new Error("読めない")));
    await new Promise((resolve) => setTimeout(resolve));
    expect([read.seen, broken.seen]).toEqual([["値"], ["失敗"]]);
  });

  it("片付けた後に届いた値と失敗は渡さない", async () => {
    const read = watch(Promise.resolve("値"));
    const broken = watch(Promise.reject(new Error("読めない")));
    read.cleanup();
    broken.cleanup();
    await new Promise((resolve) => setTimeout(resolve));
    expect([read.seen, broken.seen]).toEqual([[], []]);
  });
});
