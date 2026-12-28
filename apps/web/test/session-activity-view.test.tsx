// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivitySource } from "../src/screens/local/session-activity.ts";
import { SessionActivity, SessionActivitySpoken } from "../src/screens/local/session-activity-view.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 会話の末尾の、動いていることを示す 1 行の描き方（#762）。どれを出すかの決め方は session-activity.test.ts が見る

const NOW = Date.parse("2026-01-02T12:00:00.000Z");
const ago = (seconds: number): string => new Date(NOW - seconds * 1000).toISOString();
const sourceOf = (state: object, over: Partial<ActivitySource> = {}): ActivitySource => ({
  online: true,
  machine: { state: "online", paused: false, last_heartbeat_at: ago(0), dev_container_input: true } as ActivitySource["machine"],
  session: { last_chunk_at: ago(600), state: { kind: "waiting", at: ago(0), ...state } } as ActivitySource["session"],
  stopped: false,
  queue: null,
  approvalsWaiting: false,
  units: [],
  ...over,
});
const answered = (tokens: number, pending: object | null = null) =>
  [{ kind: "assistant", key: "a", at: ago(5), lastAt: ago(5), model: null, outputTokens: tokens, source: { lines: [0] }, blocks: pending === null ? [] : [{ type: "tool_use", id: "t", name: "Bash", input: pending, result: null, resultAgentId: null }] }] as unknown as ActivitySource["units"];

const clock = { epochMs: () => Date.now() } as Parameters<typeof SessionActivity>[0]["clock"];
const both = (source: ActivitySource) => (
  <>
    <SessionActivity source={source} clock={clock} queueSearch="?panel=queue" onOpenQueue={() => {}} />
    <SessionActivitySpoken source={source} clock={clock} />
  </>
);
const line = (host: HTMLElement) => host.querySelector(".nd-activity");
const spoken = (host: HTMLElement) => host.querySelector('[data-part="activity-status"]')?.textContent;

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("動いていることの 1 行", () => {
  it("考えている間は経過時間と token の数を出し、1 秒ごとに進む。読み上げは状態だけで、秒を含めない", () => {
    const { host } = render(both(sourceOf({ kind: "working", since: ago(14) }, { units: answered(1024) })));
    expect(line(host)?.textContent).toContain("考えています…（14 秒 · ↓ 1.0k tokens）");
    act(() => vi.advanceTimersByTime(2000));
    expect(line(host)?.textContent).toContain("考えています…（16 秒 · ↓ 1.0k tokens）");
    expect(spoken(host)).toBe("Claude が作業しています");
  });

  it("ツールを実行している間は、何を実行しているかと経過時間を出す", () => {
    const { host } = render(both(sourceOf({ kind: "working", since: ago(90) }, { units: answered(1, { command: "npm test", description: "テスト" }) })));
    expect(line(host)?.textContent).toContain("テスト を実行しています…（5 秒）");
  });

  it("裏の作業は数と経過時間を出して進捗へのリンクにし、考えている間は 1 行にまとめる。終わると消えて、終わったと読み上げる", () => {
    const background = { count: 2, since: ago(65) };
    const run = { repo: "acme", issue: 1, title: null, result: "running", step: null, reason: null, pr: null, usd: 0, started_at: ago(65), updated_at: ago(1), steps: [] };
    const queue = { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run, { ...run, issue: 2 }] } as unknown as ActivitySource["queue"];
    const { host, rerender } = render(both(sourceOf({ kind: "working", since: ago(80) }, { units: answered(1024), queue })));
    expect(line(host)?.textContent).toContain("考えています…（1 分 20 秒・裏で 2 件）");
    expect(line(host)?.querySelector("a")?.getAttribute("href")).toContain("panel=queue");
    rerender(both(sourceOf({ background })));
    expect(line(host)?.textContent).toContain("裏で作業中（2 件・1 分 5 秒）");
    expect(line(host)?.querySelector("a")?.getAttribute("href")).toContain("panel=queue");
    rerender(both(sourceOf({})));
    expect([line(host), spoken(host)]).toEqual([null, "作業が終わりました"]);
  });

  it("人の答えを待っている間は行を出さず、読み上げだけで知らせる。何も動いていなければ、どちらも出さない", () => {
    const { host, rerender } = render(both(sourceOf({})));
    expect([line(host), spoken(host)]).toEqual([null, ""]);
    rerender(both(sourceOf({ kind: "asking" })));
    expect([line(host), spoken(host)]).toEqual([null, "回答を待っています"]);
  });

  it("知らせが 3 分途切れると動いている印を消し、接続が切れたと出す。知らせが戻ると、また動く", () => {
    const { host, rerender } = render(both(sourceOf({ kind: "working", since: ago(0) })));
    act(() => vi.advanceTimersByTime(179_000));
    expect(line(host)?.querySelector(".nd-moving")).not.toBeNull();
    act(() => vi.advanceTimersByTime(2_000));
    expect(line(host)?.textContent).toBe("接続が切れています。最後に届いたのは 3 分前");
    expect([line(host)?.querySelector(".nd-moving"), spoken(host)]).toEqual([null, "接続が切れています"]);
    rerender(both(sourceOf({ kind: "working", since: ago(0), at: new Date().toISOString() })));
    expect(line(host)?.querySelector(".nd-moving")).not.toBeNull();
  });
});
