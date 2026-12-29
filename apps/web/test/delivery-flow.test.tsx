// @vitest-environment jsdom
import type { DeliveryFlow } from "@nd-factory/contracts/rows/local";
import { afterEach, describe, expect, it } from "vitest";
import { createI18n } from "../src/i18n/context.ts";
import { QueuePanelBody } from "../src/screens/local/queue-panel.tsx";
import type { SessionQueue } from "../src/screens/local/queue-view.ts";
import { textOf } from "./support/app-dom.ts";
import { NOW, render, unmountAll } from "./support/render.tsx";

// 進捗のパネルの「開発の流れ」のカード（#1834）。2 つの指標が横に並ぶかは e2e の delivery-flow.spec.ts、
// 値の取り方は apps/nd-runtime/test/delivery-flow.test.ts が見る

const WORSE: DeliveryFlow = {
  kind: "measured",
  repo: "acme/web",
  week: "2026-W52",
  compared_with: "2026-W51",
  merged: 18,
  pr_to_merge_seconds: 7200,
  pr_to_merge_change: 1500,
  reverted: 2,
  reverted_change: -1,
  worse: true,
  grown: { wait: "ci", seconds: 1200 },
};
const SAME: DeliveryFlow = { ...WORSE, repo: "acme/api", worse: false, pr_to_merge_change: 0, reverted: 0, reverted_change: 0, grown: null };

/** 進捗のパネルのカード。planned が偽なら、計画も実行も無いセッション */
function cardOf(flows: DeliveryFlow[] | undefined, planned = true): HTMLElement {
  const item = { kind: "issue", repo: "web", name: "#11", result: "queued", reason: null, title: "一覧を直す", position: 1, waits: null };
  const queue: SessionQueue = { status_version: "1", state: planned ? "running" : null, concurrency: 1, running: 0, items: planned ? [item] : [], runs: [], ...(flows === undefined ? {} : { delivery_flows: flows }) };
  const { host } = render(<QueuePanelBody queue={queue} receivedAt={null} halted={false} search="?panel=queue" now={NOW} />, createI18n("ja", "UTC", () => NOW));
  return host.querySelector<HTMLElement>('section[data-card="flow"]')!;
}
const part = (within: ParentNode, name: string) => within.querySelector(`[data-part="${name}"]`);

afterEach(unmountAll);

describe("「開発の流れ」のカード", () => {
  it("閉じて始まり、悪くなった週は見出しで分かる。2 つの指標を前の週との差と一緒に対で出し、増えた待ちを 1 つ出す", () => {
    const card = cardOf([WORSE, SAME]);
    expect(card.querySelector("details")?.open).toBe(false);
    expect(textOf(card.querySelector("summary"))).toContain("前の週より悪化");
    const web = card.querySelector('[data-flow="acme/web"]')!;
    expect(textOf(web)).toContain("2026/12/21 からの週（UTC）、マージ 18 件");
    expect(textOf(part(web, "flow-pr-to-merge"))).toMatch(/2 時間 0 分.*2026\/12\/14 からの週より 25 分 0 秒 増/);
    expect(textOf(part(web, "flow-reverted"))).toMatch(/2 件.*2026\/12\/14 からの週より 1 件 減/);
    expect(textOf(part(web, "flow-grown"))).toBe("いちばん増えた待ち: CI の待ち（1 件あたり平均 20 分 0 秒 増）");
    const api = card.querySelector('[data-flow="acme/api"]')!;
    expect([part(api, "flow-pr-to-merge"), part(api, "flow-reverted")]).not.toContain(null);
    expect(part(api, "flow-grown")).toBeNull();
  });

  it("悪くなった週が無ければ、見出しに悪化を出さない", () => {
    expect(textOf(cardOf([SAME]).querySelector("summary"))).not.toContain("悪化");
  });

  it("件数が足りない週は、2 つの値のどちらも出さずに理由を出す", () => {
    const card = cardOf([{ kind: "not_shown", repo: "acme/web", week: "2026-W52", reason: "few" }]);
    expect(textOf(part(card, "flow-not-shown"))).toBe("この週か前の週のマージの件数が少なく比べられないので、値を出していません");
    expect(card.querySelector("dl")).toBeNull();
    expect(textOf(card.querySelector("summary"))).not.toContain("悪化");
  });

  it.each([["計画があるとき", true], ["計画も実行も無いとき", false]])("集計をまだ受けていないことを出す（%s）", (_name, planned) => {
    const card = cardOf(undefined, planned);
    expect(textOf(part(card, "flow-waiting"))).toContain("集計をまだ受けていません");
    expect(card.querySelector("dl")).toBeNull();
  });
});
