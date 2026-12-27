import { describe, expect, it } from "vitest";
import { deliveryFlow } from "@nd-factory/contracts/rows/local";
import { deliveryFlowOf, type FlowFacts, readDeliveryFlows } from "../src/delivery-flow.ts";

// 開発の流れの指標（docs/nd-factory/detail/delivery-flow.md。#1834）。JSON は NDF 12.20.0 の `ndf run --report` の形で、値は作り物

const issue = (week: string, waits: { ci?: number; queue?: number; human?: number }, over: object = {}) => ({
  kind: "issue", name: "#88", result: "done", pr: 1362, lead_seconds: 2425, week,
  breakdown: { ai: 1003, check: 146, ci: 0, queue: 0, human: 0, stopped: 31, other: 25, ...waits }, ...over,
}); // prettier-ignore
const LAST = { week: "2026-W51", merged: 4, pr_to_merge_seconds_median: 1800, reverted: 1, reverted_rate: 0.25 };
const NOW = {
  week: "2026-W52", merged: 5, pr_to_merge_seconds_median: 2400.5, reverted: 3, reverted_rate: 0.6, compared_with: "2026-W51",
  change: { lead_seconds_median: 100, pr_to_merge_seconds_median: 600.5, usd_median: 1, rework_rate: 0, reverted_rate: 0.35 }, improved: false,
}; // prettier-ignore
const report = (by_week: unknown[], items: unknown[] = [], repo: string | null = "acme/web") => ({ tool: "run", status: "ok", items, metrics: { repo, by_week } });
const change = (over: object) => ({ ...NOW, change: { ...NOW.change, ...over } });

describe("deliveryFlowOf", () => {
  it("いちばん新しい週の 2 つの値と前の週との差を写し、延びた週には、1 件あたりの平均が最も増えた待ちを 1 つ添える", () => {
    const items = [issue("2026-W51", { ci: 600 }), issue("2026-W51", { ci: 600, human: 100 }), issue("2026-W52", { ci: 700, human: 1000 }), issue("2026-W52", { ci: 700 }), issue("2026-W52", { queue: 90_000 }, { lead_seconds: null })];
    const flow = deliveryFlowOf(report([LAST, NOW], items), "web");
    expect(flow).toEqual({
      kind: "measured", repo: "acme/web", week: "2026-W52", compared_with: "2026-W51", merged: 5,
      pr_to_merge_seconds: 2400.5, pr_to_merge_change: 600.5, reverted: 3, reverted_change: 2, worse: true, grown: { wait: "human", seconds: 450 },
    }); // prettier-ignore
    expect(deliveryFlow.parse(flow)).toEqual(flow);
  });

  it.each([
    ["時間が延びても、どの待ちも増えていない", NOW, { worse: true, grown: null }],
    ["時間が縮んで取り消しの割合が増えた", change({ pr_to_merge_seconds_median: -60 }), { worse: true, grown: null }],
    ["どちらも悪くなっていない", change({ pr_to_merge_seconds_median: 0, reverted_rate: -0.1 }), { worse: false, grown: null }],
  ])("悪くなったか: %s", (_name, now, expected) => {
    expect(deliveryFlowOf(report([LAST, now]), "web")).toMatchObject({ kind: "measured", ...expected });
  });

  it.each([
    ["マージの記録がまだ無い", [], null, "no_record"],
    ["前の週が無い", [LAST], "2026-W51", "first_week"],
    ["件数が少なく NDF が差を空にした", [LAST, change({ lead_seconds_median: null, pr_to_merge_seconds_median: null, reverted_rate: null })], "2026-W52", "few"],
    ["NDF が取り消しを数えられなかった", [LAST, { ...change({ reverted_rate: null }), reverted: null }], "2026-W52", "no_value"],
    ["2 つの値を持たない前の NDF", [LAST, { week: "2026-W52", merged: 5, compared_with: "2026-W51", change: { lead_seconds_median: 1 } }], "2026-W52", "no_value"],
  ])("値を 1 つも出さずに理由を返す: %s", (_name, weeks, week, reason) => {
    expect(deliveryFlowOf(report(weeks, [], null), "web")).toEqual({ kind: "not_shown", repo: "web", week, reason });
  });

  it("集計の形でなければ null", () => {
    expect(deliveryFlowOf({ items: [], metrics: { status_version: 1 } }, "web")).toBeNull();
    expect(deliveryFlowOf(null, "web")).toBeNull();
  });
});

describe("readDeliveryFlows", () => {
  it("1 時間は読み直さず、読めなければ前の値を残して 5 分後に読み直す", async () => {
    const facts: FlowFacts = new Map();
    let [reads, reply]: [number, unknown] = [0, null];
    const at = async (minutes: number) => await readDeliveryFlows([{ path: null, name: "web" }], facts, minutes * 60_000, async () => ((reads += 1), reply));
    expect([await at(0), await at(4), reads]).toEqual([[], [], 1]);
    reply = report([LAST, NOW]);
    expect(await at(5)).toHaveLength(1);
    reply = null;
    expect([await at(64), reads]).toEqual([[expect.objectContaining({ week: "2026-W52" })], 2]);
    expect([await at(65), reads]).toEqual([[expect.objectContaining({ week: "2026-W52" })], 3]);
  });
});
