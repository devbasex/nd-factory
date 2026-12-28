import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { conversationsBusy, createStandby, createStandbyClock, queueQuiet, STANDBY_AFTER_MS } from "../src/session-standby.ts";

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const queue = (over: Partial<SessionQueue> = {}): SessionQueue => ({ status_version: "1", state: "running", concurrency: 2, running: 0, items: [], runs: [], ...over });
const item = (result: string, kind = "issue"): SessionQueue["items"][number] => ({ kind, repo: "web", name: "#12", result, reason: null, title: null, position: null, waits: null });
const run = (result: string): SessionQueue["runs"][number] => ({ repo: "web", issue: 12, result, step: null, reason: null, pr: null, usd: 0, started_at: null, updated_at: "2026-12-21T01:00:00Z", steps: null });

describe("キューが空か（#1568）", () => {
  it("進行中（実行中）と順番待ち（スロットの空きを待つ・答えを受けて続きを待つ・ロック待ち）があれば空でない", () => {
    for (const result of ["running", "queued", "answered"]) expect(queueQuiet(queue({ items: [item(result)] }))).toBe(false);
    expect(queueQuiet(queue({ items: [item("locked", "release")] }))).toBe(false);
    for (const result of ["running", "queued"]) expect(queueQuiet(queue({ runs: [run(result)] }))).toBe(false);
  });

  it("人の確認・着手の条件・前工程・失敗・中断・承認待ち・済んだもの・ほかのマシンが流す Issue は、残っていても空とする", () => {
    const left = ["human_work", "waiting_on", "blocked", "stuck", "asking", "done", "locked"].map((result) => item(result));
    expect(queueQuiet(queue({ items: left, runs: [run("stopped_by_user"), run("waiting"), run("done")] }))).toBe(true);
  });

  it("計画の AI の会話（課題発見・棚卸しなど）が動いている間と、読めなかったキューは空としない", () => {
    const talk = { form: "secretary", session: null, steps: [], started_at: "2026-12-21T01:00:00Z", ended_at: null, keep_until: null, transcript: false, fallback: null };
    expect(queueQuiet(queue({ talks: [talk] }))).toBe(false);
    expect(queueQuiet(queue({ talks: [{ ...talk, ended_at: "2026-12-21T01:05:00Z" }] }))).toBe(true);
    expect(queueQuiet(queue({ unread: true }))).toBe(false);
  });
});

describe("会話が作業中か（#1568）", () => {
  const conversation = (kind: "working" | "waiting" | "asking", background?: true) => ({ container_id: SES, state: { kind, at: "2026-12-21T01:00:00Z", ...(background === undefined ? {} : { background: { count: 1, since: "2026-12-21T01:00:00Z" } }) } });

  it("そのセッションの会話のどれかが作業中か、裏の作業を残していれば真。ほかのセッションの会話は見ない", () => {
    expect(conversationsBusy(SES, [conversation("waiting"), conversation("working")])).toBe(true);
    expect(conversationsBusy(SES, [conversation("waiting", true)])).toBe(true);
    expect(conversationsBusy(SES, [conversation("waiting"), conversation("asking")])).toBe(false);
    expect(conversationsBusy(SES, [{ ...conversation("working"), container_id: "ses_other" }])).toBe(false);
  });
});

describe("待機モードに入るまでの時間（#1568）", () => {
  const quiet = (q: boolean | undefined, standby = false) => [{ session_id: SES, quiet: q, standby }];

  it("空のまま 50 分たったら入れる。それより前は入れない", () => {
    const clock = createStandbyClock();
    expect(clock.observe(quiet(true), 0)).toEqual([]);
    expect(clock.observe(quiet(true), STANDBY_AFTER_MS - 1)).toEqual([]);
    expect(clock.observe(quiet(true), STANDBY_AFTER_MS)).toEqual([SES]);
  });

  it("途中で 1 件でも現れたら、そこから測り直す", () => {
    const clock = createStandbyClock();
    clock.observe(quiet(true), 0);
    clock.observe(quiet(false), 30 * 60_000);
    clock.observe(quiet(true), 31 * 60_000);
    expect(clock.observe(quiet(true), STANDBY_AFTER_MS + 1)).toEqual([]);
    expect(clock.observe(quiet(true), 31 * 60_000 + STANDBY_AFTER_MS)).toEqual([SES]);
  });

  it("キューを読めていないとき・待機モードにいるとき・コンテナが無くなったときは測り直す。測り直しを頼まれたときも", () => {
    const clock = createStandbyClock();
    for (const reset of [() => clock.observe(quiet(undefined), 10), () => clock.observe(quiet(true, true), 10), () => clock.observe([], 10), () => clock.reset(SES)]) {
      clock.observe(quiet(true), 0);
      reset();
      expect(clock.observe(quiet(true), STANDBY_AFTER_MS)).toEqual([]);
      clock.reset(SES);
    }
  });
});

describe("ハートビートと人の操作から、待機モードに入れる・戻す（#1568）", () => {
  const door = () => {
    const calls: string[] = [];
    return { calls, standby: (id: string) => calls.push(`standby ${id}`), wake: (id: string) => calls.push(`wake ${id}`) };
  };
  const running = (standby_at?: string | null) => [{ session_id: SES, state: "running" as const, ...(standby_at === undefined ? {} : { standby_at }) }];
  const queues = (q: SessionQueue = queue()) => new Map([[SES, q]]);
  const working = [{ container_id: SES, state: { kind: "working" as const, at: "2026-12-21T01:00:00Z" } }];

  it("進行中も順番待ちも無く、会話も作業していないまま 50 分たったら 1 回だけ入れる", () => {
    const d = door();
    const standby = createStandby(d);
    standby.observe(running(null), queues(), [], 0);
    standby.observe(running(null), queues(), [], STANDBY_AFTER_MS);
    standby.observe(running(null), queues(), [], STANDBY_AFTER_MS + 60_000);
    expect(d.calls).toEqual([`standby ${SES}`]);
  });

  it("途中で順番待ちが現れるか会話が作業したら測り直し、待機モードにいる間・止まったコンテナ・キューを読めていないセッションでは入れない", () => {
    const d = door();
    const standby = createStandby(d);
    standby.observe(running(null), queues(), [], 0);
    standby.observe(running(null), queues(queue({ items: [item("queued")] })), [], 10 * 60_000);
    standby.observe(running(null), queues(), working, 20 * 60_000);
    standby.observe(running(null), queues(), [], 30 * 60_000);
    standby.observe(running(null), queues(), [], STANDBY_AFTER_MS + 20 * 60_000);
    expect(d.calls).toEqual([]);
    standby.observe(running("2026-12-21T01:00:00.000Z"), queues(), [], 0);
    standby.observe(running("2026-12-21T01:00:00.000Z"), queues(), [], STANDBY_AFTER_MS);
    standby.observe([{ session_id: SES, state: "stopped" }], queues(), [], STANDBY_AFTER_MS * 2);
    standby.observe(running(null), new Map(), [], STANDBY_AFTER_MS * 3);
    standby.observe(running(null), new Map(), [], STANDBY_AFTER_MS * 4);
    expect(d.calls).toEqual([]);
  });

  it("人がセッションの会話へ文を送るか答えたら戻し、時間を測り直す。開発コンテナの会話では何もしない", () => {
    const d = door();
    const standby = createStandby(d);
    standby.observe(running(null), queues(), [], 0);
    standby.touched([SES, SES, "c1-aaaaaa"]);
    expect(d.calls).toEqual([`wake ${SES}`]);
    standby.observe(running(null), queues(), [], STANDBY_AFTER_MS);
    expect(d.calls).toEqual([`wake ${SES}`]);
  });
});
