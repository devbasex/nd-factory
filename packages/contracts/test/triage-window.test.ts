import { describe, expect, it } from "vitest";
import { disconnectionsOf, settledDisconnections } from "../src/triage-window.ts";

// PC の接続が切れていた間（#3606）
const T0 = Date.parse("2026-12-30T00:00:00.000Z");
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

describe("PC の接続が切れていた間", () => {
  it("最後のハートビートから 90 秒までは切れたとせず、過ぎたらそこから切れているとする", () => {
    expect(disconnectionsOf({ last_heartbeat_at: at(0) }, T0 + 90_000)).toEqual([]);
    expect(disconnectionsOf({ last_heartbeat_at: at(0) }, T0 + 90_001)).toEqual([{ from: at(90), to: null }]);
    expect(disconnectionsOf({}, T0)).toEqual([]);
  });

  it("連絡が届いたら今で終え、80 分より前に終わったものは落とす", () => {
    const disconnections = [{ from: at(0), to: at(600) }, { from: at(700), to: at(900) }];
    const now = T0 + (600 + 80 * 60) * 1000;
    expect(settledDisconnections({ last_heartbeat_at: at(1000), disconnections }, now)).toEqual([disconnections[1], { from: at(1090), to: new Date(now).toISOString() }]);
  });
});
