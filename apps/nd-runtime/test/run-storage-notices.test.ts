import { afterEach, describe, expect, it } from "vitest";
import type { PowerWatchDeps } from "../src/power-watch.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// 連絡が途絶える前に理由を送る（#1763。docs/nd-factory/disk-space.md の「連絡が途絶えたとき」）。run を偽のサーバーと手で進める時計で動かす

let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  h = null;
});

/** 電源の見張りの偽物。受けた口を返す */
function fakePower() {
  const watch: { current: Pick<PowerWatchDeps, "onEvent" | "onSlept"> | null; stopped: boolean } = { current: null, stopped: false };
  return {
    watch,
    powerWatch: (deps: Pick<PowerWatchDeps, "onEvent" | "onSlept" | "logger">) => {
      watch.current = deps;
      return () => {
        watch.stopped = true;
      };
    },
  };
}

describe("止まる理由をサーバーへ送る", () => {
  it("スリープに入ると知らされたら、次の間隔を待たずに理由を載せたハートビートを送り、送り終えてから見張りに返す。次のハートビートには載せない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const power = fakePower();
    h.start({ powerWatch: power.powerWatch });
    await h.runUntil(() => h!.server.heartbeats.length >= 1);
    expect(h.server.heartbeats[0]).not.toHaveProperty("offline_reason");
    let released = false;
    void power.watch.current!.onEvent("sleep").then(() => {
      released = true;
    });
    await h.runUntil(() => released);
    expect(h.server.heartbeats.at(-1)).toMatchObject({ offline_reason: "sleep" });
    const count = h.server.heartbeats.length;
    await h.runUntil(() => h!.server.heartbeats.length > count);
    expect(h.server.heartbeats.at(-1)).not.toHaveProperty("offline_reason");
  });

  it("止める合図を受けたら、見張りを止め、シャットダウンを理由にした最後のハートビートを 1 回送る", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const power = fakePower();
    h.start({ powerWatch: power.powerWatch });
    await h.runUntil(() => h!.server.heartbeats.length >= 1);
    const count = h.server.heartbeats.length;
    await h.stop();
    expect(power.watch.stopped).toBe(true);
    expect(h.server.heartbeats.slice(count)).toEqual([expect.objectContaining({ offline_reason: "shutdown" })]);
  });
});
