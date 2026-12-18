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
  name: id, title: id, role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: "2026-01-02T23:00:00.000Z", status: null, status_received_at: null, open_questions: [], state: null, continues: null,
});

const ACTIVE = [talk("dev-1", "live-1", "running"), talk("dev-2", "live-2", "running")];
// 1 ページの上限（100 件）を超える数の過去のセッション
const ENDED = Array.from({ length: 120 }, (_, n) => talk(`old-${n}`, `old-${n}`, "stopped"));

// local_sessions.list の state を API と同じく見て、呼ばれた入力を残す
function fakeClient() {
  const sessionReads: Row[] = [];
  const client = {
    call: async (name: string, items: Row[]) => {
      if (name === "machines.list") return reply(list([machine]));
      if (name !== "local_sessions.list") return reply(list([]));
      const item = items[0] ?? {};
      sessionReads.push(item);
      if (item["state"] === "active") return reply(list(ACTIVE));
      if (item["state"] === "ended") return reply(list(ENDED));
      return reply(list([...ACTIVE, ...ENDED]));
    },
  } as unknown as RouteClient<"R2">;
  return { client, sessionReads, statesRead: () => sessionReads.map((item) => item["state"] ?? "all") };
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
  // 本物の時間を待たずに、5 秒ごとと 60 秒ごとの読み直しを進める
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

  it("求められたときだけ過去のセッションを 1 回読んで一覧に足し、5 秒ごとには読み直さず、60 秒ごとに読み直す", async () => {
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
});
