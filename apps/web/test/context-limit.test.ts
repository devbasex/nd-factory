// @vitest-environment jsdom
import { type ComponentProps, createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ContextLimitNotice } from "../src/screens/local/context-limit.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 会話の量が NDF の運用上限に達したことの知らせ（#881）。しきい値は作り物

type Props = ComponentProps<typeof ContextLimitNotice>;
const AT = "2026-12-16T00:00:00.000Z";
const notice = (used_tokens: number, over: Partial<Props> = {}, state: Props["session"]["state"] = { kind: "waiting", at: AT }, limit: number | undefined = 150_000) =>
  render(
    createElement(ContextLimitNotice, {
      session: { status: { schema: 1, context: { used_tokens, decide_from: 120_000, ...(limit === undefined ? {} : { limit }) } }, state },
      queue: null,
      relayed: true,
      ...over,
    }),
  ).host;
const run = (issue: number, result: string) => ({ repo: "-", issue, title: null, result, step: null, reason: null, pr: null, usd: null, started_at: null, updated_at: AT, steps: null });
const queue = { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run(86, "running"), run(90, "done"), run(539, "running")] } as unknown as Props["queue"];

afterEach(unmountAll);

describe("ContextLimitNotice", () => {
  it("上限に届くまでと、しきい値が届いていない会話では描かない", () => {
    expect(notice(149_999).innerHTML).toBe("");
    const { context: _without, ...status } = { schema: 1 as const, context: {} };
    expect(notice(0, { session: { status, state: null } }).innerHTML).toBe("");
    expect(notice(0, { session: { status: { schema: 1, context: { used_tokens: 900_000 } }, state: null } }).innerHTML).toBe("");
  });

  it("故障でないこと・次に起きること・待っている裏の ndf run を 1 か所に出す", () => {
    const text = notice(162_000, { queue }, { kind: "waiting", at: AT, background: { count: 2, since: AT } }).textContent;
    for (const part of ["162k / 150k", "故障ではありません", "新しい会話へ切り替わるのを待っています", "裏の作業 2 件", "#86・#539"]) expect(text).toContain(part);
    expect(text).not.toContain("#90");
  });

  it("会話に残る裏の作業が無ければ、動いている ndf run があっても、待っているとは言わない", () => {
    expect(notice(162_000, { queue }).textContent).not.toContain("#86");
  });

  it("中継の中かが分からない会話では、自分で切り替える方法も出す", () => {
    const text = notice(162_000, { relayed: false }).textContent;
    expect(text).toContain("新しい会話へ貼ってください");
    expect(text).not.toContain("切り替わるのを待っています");
  });
});
