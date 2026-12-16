import { describe, expect, it } from "vitest";
import { newWorld, pushBytes, pushGap, pushLines } from "../e2e/support/local-server.ts";

// NOTE: 現状固定（#801 のリファクタリングの前に、e2e の作り物のサーバーがチャンクを足す形を固定する）。根拠は仕様でなく今の出力
describe("作り物のサーバーのチャンクの足し方（現状固定）", () => {
  it("行・バイト列・欠けを、連番を続け、同じ会話ログの ID のオフセットを続けて足す", () => {
    const world = newWorld();
    pushLines(world, ["a", "bc"]);
    pushBytes(world, new Uint8Array([1, 2, 3]));
    pushGap(world, "paused", 7);
    pushLines(world, ["x"], "fedcba9876543210-1");
    pushGap(world, "missing");
    expect(world.chunks).toEqual([
      { seq: 1001, file_id: "0123456789abcdef-0", offset: 0, length: 2, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: "YQo=" },
      { seq: 1002, file_id: "0123456789abcdef-0", offset: 2, length: 3, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: "YmMK" },
      { seq: 1003, file_id: "0123456789abcdef-0", offset: 5, length: 3, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: "AQID" },
      { seq: 1004, file_id: "0123456789abcdef-0", offset: 8, length: 7, read_at: "2026-01-02T00:00:00.000Z", gap: true, gap_reason: "paused", body: null },
      { seq: 1005, file_id: "fedcba9876543210-1", offset: 0, length: 2, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: "eAo=" },
      { seq: 1006, file_id: "0123456789abcdef-0", offset: 15, length: 100, read_at: "2026-01-02T00:00:00.000Z", gap: true, gap_reason: "missing", body: null },
    ]);
  });
});
