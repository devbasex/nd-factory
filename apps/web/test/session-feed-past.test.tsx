// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { PAST_POLL_MS } from "../src/screens/local/past-feed.ts";
import { type SessionFeed, useSessionFeed } from "../src/screens/local/session-feed.ts";
import { NOW, render, unmountAll } from "./support/render.tsx";

// 枠のセッションの一覧の読み出しの回数（#1267）。最初の描画と 5 秒ごとの読み直しは動いている置き場の会話だけを読み、
// 止まった置き場の会話は求められたときだけ読む

type Row = Record<string, unknown>;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";

const reply = (first: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [first] as never }, retryAfter: null, date: null, owner: SESSION });
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

const io: ScreenIo = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;

const machine: Row = { machine_id: MACHINE, name: "acme-pc", state: "online", dev_container_input: true, last_heartbeat_at: "2026-01-02T23:59:00.000Z", paused: false, places: [] };
const talk = (container: string, id: string, placeState: string): Row => ({
  machine_id: MACHINE, container_id: container, place: { name: container }, place_state: placeState, session_id: id, agent_id: null, parent_file_id: null, tool_use_id: null,
  name: id, role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: "2026-01-02T23:00:00.000Z", status: null, status_received_at: null, open_questions: [], state: null, continues: null,
});

const ACTIVE = [talk("dev-1", "live-1", "running"), talk("dev-2", "live-2", "running")];
// 1 ページの上限（100 件）を超える数の過去のセッション
const ENDED = Array.from({ length: 120 }, (_, n) => talk(`old-${n}`, `old-${n}`, "stopped"));

// local_sessions.list の state を API と同じく見て、呼ばれた入力を残す
function fakeClient(replies: Readonly<Record<string, Row[]>> = {}, sessionsOf: (state: "active" | "ended") => Row[] = (state) => (state === "active" ? ACTIVE : ENDED)) {
  const sessionReads: Row[] = [];
  const containerReads: Row[] = [];
  const client = {
    call: async (name: string, items: Row[]) => {
      if (name === "session_containers.list") containerReads.push(...items);
      if (name === "machines.list") return reply(list([machine]));
      const given = replies[name];
      if (given !== undefined) return reply(list(given));
      if (name !== "local_sessions.list") return reply(list([]));
      const item = items[0] ?? {};
      sessionReads.push(item);
      if (item["state"] === "active") return reply(list(sessionsOf("active")));
      if (item["state"] === "ended") return reply(list(sessionsOf("ended")));
      return reply(list([...ACTIVE, ...ENDED]));
    },
  } as unknown as RouteClient<"R2">;
  return { client, sessionReads, containerReads, statesRead: () => sessionReads.map((item) => item["state"] ?? "all") };
}

let feed: SessionFeed | null = null;

function Probe({ client, watch }: { client: RouteClient<"R2">; watch: boolean }) {
  const [source] = useState(() => ({ client, io, online: true, teams: [], projects: [] }));
  const current = useSessionFeed(source);
  feed = current;
  const { watchPast } = current;
  useEffect(() => (watch ? watchPast() : undefined), [watch, watchPast]);
  return null;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

const ids = () => (feed?.rows ?? []).map((row) => row.row.session_id);

beforeEach(() => {
  // 本物の時間を待たずに、5 秒ごとと長い間隔の読み直しを進める
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  feed = null;
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("枠のセッションの一覧の読み出し（#1267）", () => {
  it("過去のセッションが 100 件を超えても、最初の描画は動いているセッションの 1 回の読み出しで済む", async () => {
    const { client, statesRead } = fakeClient();
    render(<Probe client={client} watch={false} />);
    await settle();
    expect(feed?.kind).toBe("ready");
    expect(ids().sort()).toEqual(["live-1", "live-2"]);
    expect(statesRead()).toEqual(["active"]);
    expect(feed?.past).toBe("idle");
  });

  it("最初の描画でも 5 秒ごとの読み直しでも、ブランチの一覧を頼まない（#3575）", async () => {
    const { client, containerReads } = fakeClient();
    render(<Probe client={client} watch={false} />);
    await settle();
    await act(async () => void vi.advanceTimersByTime(5000));
    await settle();
    expect(containerReads.length).toBeGreaterThanOrEqual(2);
    expect(containerReads.filter((item) => "branches" in item)).toEqual([]);
  });

  it("5 秒ごとの読み直しは動いているセッションだけを読み、過去のセッションを読まない", async () => {
    const { client, statesRead } = fakeClient();
    render(<Probe client={client} watch={false} />);
    await settle();
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      await settle();
    }
    expect(statesRead().length).toBeGreaterThanOrEqual(4);
    expect(new Set(statesRead())).toEqual(new Set(["active"]));
  });

  it("読み直しの途中でページが見える状態へ戻ったら、その読み直しが終わった後に、5 秒を待たずにもう 1 回読む", async () => {
    const { client, statesRead } = fakeClient();
    let release: () => void = () => {};
    let held: Promise<void> | null = null;
    const slow = {
      call: async (name: string, items: Row[]) => {
        const found = await (client.call as unknown as (name: string, items: Row[]) => Promise<ApiReply>)(name, items);
        if (name === "machines.list" && held !== null) await held;
        return found;
      },
    } as unknown as RouteClient<"R2">;
    render(<Probe client={slow} watch={false} />);
    await settle();
    const before = statesRead().length;
    held = new Promise((resolve) => void (release = resolve));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await settle();
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    const during = statesRead().length;
    held = null;
    release();
    await settle();
    expect(during - before).toBeLessThanOrEqual(1);
    expect(statesRead().length).toBe(before + 2);
  });

  it("求められたときだけ過去のセッションを 1 回読んで一覧に足し、5 秒ごとには読み直さず、長い間隔で読み直す", async () => {
    const { client, statesRead } = fakeClient();
    const { rerender } = render(<Probe client={client} watch={false} />);
    await settle();
    expect(statesRead()).not.toContain("ended");
    rerender(<Probe client={client} watch />);
    await settle();
    expect(feed?.past).toBe("ready");
    expect(ids()).toHaveLength(ACTIVE.length + ENDED.length);
    const endedReads = () => statesRead().filter((state) => state === "ended").length;
    expect(endedReads()).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(5000 * 3);
    });
    await settle();
    expect(endedReads()).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(PAST_POLL_MS);
    });
    await settle();
    expect(endedReads()).toBe(2);
    // 求めるのを止めたら、もう読まない
    rerender(<Probe client={client} watch={false} />);
    await act(async () => {
      vi.advanceTimersByTime(PAST_POLL_MS * 2);
    });
    await settle();
    expect(endedReads()).toBe(2);
  });

  // 1 回で 30 日分の会話を読むので、1 分ごとに読むと読み取りの費用の多くを占める（#3324）
  it("過去のセッションを読む間隔は 10 分で、その内にページへ戻っても読み直さない", async () => {
    const { client, statesRead } = fakeClient();
    render(<Probe client={client} watch />);
    await settle();
    const endedReads = () => statesRead().filter((state) => state === "ended").length;
    expect(endedReads()).toBe(1);
    await act(async () => void vi.advanceTimersByTime(9 * 60_000));
    await settle();
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(endedReads()).toBe(1);
    await act(async () => void vi.advanceTimersByTime(10 * 60_000));
    await settle();
    expect(endedReads()).toBe(2);
  });

  it("動いていたセッションが止まったら、間隔を待たずに過去のセッションを読み直し、一覧に残す", async () => {
    const stopped = talk("dev-2", "live-2", "stopped");
    let isStopped = false;
    const { client, statesRead } = fakeClient({}, (state) => (state === "active" ? (isStopped ? ACTIVE.slice(0, 1) : ACTIVE) : isStopped ? [...ENDED, stopped] : ENDED));
    render(<Probe client={client} watch />);
    await settle();
    const endedReads = () => statesRead().filter((state) => state === "ended").length;
    expect(endedReads()).toBe(1);
    isStopped = true;
    await act(async () => void vi.advanceTimersByTime(5000));
    await settle();
    expect(endedReads()).toBe(2);
    expect(ids()).toContain("live-2");
    // 止まったままなら、もう読み直さない
    await act(async () => void vi.advanceTimersByTime(5000 * 3));
    await settle();
    expect(endedReads()).toBe(2);
  });

  it("止まったセッションのコンテナのキューに中断した実行があれば、求められなくても過去のセッションを読み、その会話を一覧と「承認待ち・問い合わせ」に結ぶ", async () => {
    // old-0 は止まったセッションのコンテナで、停止の前に最後に実行中と届いた実行がある
    const at = "2026-01-02T05:00:00.000Z";
    const container: Row = { machine_id: MACHINE, session_id: "old-0", project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000e301", repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, consultation: null, state: "stopped", step: null, problem: null, unsaved: null, continued_run: null, dismissed_runs: [], dismissed_items: [], created_at: at, updated_at: at };
    const run: Row = { repo: "-", issue: 12, title: "作業 12", result: "running", step: "merge", reason: null, pr: 9, usd: 0.4, started_at: at, updated_at: at, steps: null };
    const queue: Row = { machine_id: MACHINE, session_id: "old-0", queue: { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run] }, received_at: at };
    const { client, statesRead } = fakeClient({ "session_containers.list": [container], "session_queues.list": [queue] });
    render(<Probe client={client} watch={false} />);
    await settle();
    expect(statesRead()).toContain("ended");
    expect(ids()).toContain("old-0");
  });
});

// 現状固定（#3369）。useSessionFeed を分ける前の出力を期待値にした
describe("枠のセッションの一覧の状態", () => {
  type Source = Partial<Parameters<typeof useSessionFeed>[0]>;
  function Shown({ source }: { source: Parameters<typeof useSessionFeed>[0] }) {
    feed = useSessionFeed(source);
    return null;
  }
  async function show(client: RouteClient<"R2">, given: Source = {}) {
    const source = { client, io, online: true, teams: [], projects: [], ...given };
    const { rerender } = render(<Shown source={source} />);
    await settle();
    return { become: async (next: Source) => (rerender(<Shown source={{ ...source, ...next }} />), await settle()) };
  }
  const offline = { online: false, io: { ...io, online: () => false } };
  const answering = (answer: () => Promise<ApiReply>) => ({ call: answer }) as unknown as RouteClient<"R2">;

  it.each([
    ["読んでいる途中", answering(() => new Promise(() => {})), {}, "loading"],
    ["読めなかった", answering(async () => reply({ ok: false, status: 503, reason: "unavailable" })), {}, "error"],
    ["つながらず、端末にも残っていない", fakeClient().client, offline, "uncached"],
  ] as const)("%sときは、その状態だけを返し、今の値は分からないものにする", async (_name, client, given, kind) => {
    await show(client, given);
    expect([feed!.kind, feed!.rows, feed!.facts, feed!.bell, feed!.queues, feed!.approvalsMark]).toEqual([kind, [], null, null, null, null]);
  });

  it("つながりが切れると、行を残したまま今の値を分からないものにし、戻ると 5 秒を待たずに読み直す", async () => {
    const { client, statesRead } = fakeClient();
    const { become } = await show(client);
    expect(feed!.facts).not.toBeNull();
    expect(feed!.queues).toEqual([]);
    await become({ online: false });
    expect([ids().length, feed!.facts]).toEqual([2, null]);
    const before = statesRead().length;
    await become({ online: true });
    expect([statesRead().length - before, feed!.facts === null]).toEqual([1, false]);
  });

  it("別の PC へ移したセッションの元の行は、移動を追う間だけ、一覧から外して movedAway に分ける", async () => {
    const at = "2026-01-02T05:00:00.000Z";
    const moved: Row = { machine_id: MACHINE, session_id: "dev-1", project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000e301", repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, consultation: null, state: "moved", moved_to: "mch_01935b4e-7c2a-7d10-8f3e-00000000e202", step: null, problem: null, unsaved: null, continued_run: null, dismissed_runs: [], dismissed_items: [], approvals_mark: "m1", created_at: at, updated_at: at };
    const { client } = fakeClient({ "session_containers.list": [moved] });
    const { become } = await show(client, { followsMoves: true });
    const away = () => feed!.movedAway.map((row) => row.row.session_id);
    expect([ids(), away(), feed!.containers.length, feed!.approvalsMark]).toEqual([["live-2"], ["live-1"], 1, "dev-1:m1"]);
    await become({ followsMoves: false });
    expect([ids().sort(), away()]).toEqual([["live-1", "live-2"], []]);
  });
});
