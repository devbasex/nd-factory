// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SessionCleanup, SessionCleanupContext, SessionKeptNotice, useSessionCleanup } from "../src/screens/local/session-cleanup.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// 元のセッションを選んだ後の、空のセッションの片付け（#868）

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const EMPTY = { machine_id: MACHINE, session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e401" };
const TARGET = { machine_id: MACHINE, session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e402" };
type Row = Record<string, unknown>;

const container = (place: typeof EMPTY, over: Row = {}): Row => ({ ...place, repository: "acme/web", name: null, state: "running", unsaved: null, updated_at: "2026-01-02T23:59:00.000Z", ...over });
const talk = (over: Row = {}): Row => ({ machine_id: MACHINE, container_id: EMPTY.session_id, session_id: "claude-1", agent_id: null, role: "organizer", continues: null, started_at: "2026-01-02T23:59:00.000Z", state: { kind: "waiting", at: "2026-01-02T23:59:00.000Z" }, ...over });
const chunk = (line: Row): Row => {
  const body = Buffer.from(`${JSON.stringify(line)}\n`);
  return { seq: 1, file_id: "0123456789abcdef-0", offset: 0, length: body.length, gap: false, gap_reason: null, body: body.toString("base64") };
};

type World = { empty: Row | null; target: Row; talks: Row[]; messages: Row[]; inputs: Row[]; machine: Row; more: boolean; unreadable: string | null; deletes: Row[] };
const IO = {
  online: () => true,
  readTime: async () => null,
  device: { begin: async () => ({}), pendingOf: async () => null, watch: () => () => {}, records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} }, subscribe: () => () => {} },
  auth: { current: () => ({ userId: "usr_example-a", fingerprint: "fp-a" }), isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => Date.parse("2026-01-03T00:00:00.000Z") },
};

beforeEach(() => {
  Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
});
afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

function open(over: Partial<World> = {}) {
  const world: World = {
    empty: container(EMPTY),
    target: container(TARGET),
    talks: [talk()],
    messages: [],
    inputs: [],
    machine: { machine_id: MACHINE, state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null },
    more: false,
    unreadable: null,
    deletes: [],
    ...over,
  };
  const containers = () => [world.empty, world.target].filter((row) => row !== null);
  const call = async (name: string, items: readonly Row[]) => {
    if (name === world.unreadable) return { kind: "network" };
    const done = (result: Row) => ({ kind: "response", status: 200, date: null, result: { ok: true, results: [result] } });
    if (name === "session_containers.delete") {
      world.deletes.push(items[0]!);
      world.empty = { ...world.empty, state: "deleting", updated_at: "2026-01-03T00:00:01.000Z" };
      return done({ ok: true, item: { session_id: items[0]!["session_id"], state: "deleting" } });
    }
    const rows = name === "session_containers.list" ? containers() : name === "local_inputs.list" ? world.inputs : world.messages;
    return done({ ok: true, items: rows, next_cursor: world.more && name === "local_messages.list" ? "1" : null });
  };
  const client = { call } as never;
  const cleanup: { now: SessionCleanup | null } = { now: null };
  function Frame({ feed }: { feed: SessionFeed }) {
    cleanup.now = useSessionCleanup(client, IO as never, feed);
    return (
      <SessionFeedContext value={feed}>
        <SessionCleanupContext value={cleanup.now}>
          <SessionKeptNotice />
        </SessionCleanupContext>
      </SessionFeedContext>
    );
  }
  const feed = (): SessionFeed => ({ ...NO_FEED, kind: "ready", facts: {} as never, machines: [world.machine] as never, containers: containers() as never, rows: world.talks.map((row) => ({ row, earlier: [], name: "carul", nameIsStartedAt: false })) as never });
  const { host, rerender } = render(<Frame feed={feed()} />);
  // 枠の一覧の読み直し 1 回
  const poll = async () => {
    rerender(<Frame feed={feed()} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const discard = async () => {
    act(() => cleanup.now!.discard(EMPTY as never, TARGET as never));
    await poll();
  };
  return { world, poll, discard, cancel: () => act(() => cleanup.now!.cancel(EMPTY as never)), kept: () => host.querySelector<HTMLElement>("[data-notice]"), host };
}

describe("空のセッションの片付け", () => {
  it("元のセッションが動いていれば、空のセッションだけを、未保存の変更の数を持たずに削除する", async () => {
    const { world, poll, discard, kept } = open();
    await discard();
    await poll();
    expect(world.deletes).toEqual([EMPTY]);
    world.empty = null;
    await poll();
    expect(kept()).toBeNull();
    expect(world.deletes).toEqual([EMPTY]);
  });

  it("再開を選んだときは、元のセッションが動き始めるまで消さず、失敗している間も残す", async () => {
    const { world, poll, discard } = open({ target: container(TARGET, { state: "stopped" }) });
    await discard();
    for (const state of ["resuming", "failed"]) {
      world.target = container(TARGET, { state });
      await poll();
      expect(world.deletes).toEqual([]);
    }
    world.target = container(TARGET);
    await poll();
    expect(world.deletes).toEqual([EMPTY]);
  });

  it("元のセッションが動く前に空のセッションへ戻ったら、片付けをやめる", async () => {
    const { world, poll, discard, cancel } = open({ target: container(TARGET, { state: "resuming" }) });
    await discard();
    cancel();
    world.target = container(TARGET);
    await poll();
    expect(world.deletes).toEqual([]);
  });

  const human = chunk({ type: "user", uuid: "u-1", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "直してください" } });
  it.each<[string, Partial<World>, string]>([
    ["人の発言がある", { messages: [human] }, "asked"],
    ["送った文がまだ会話に載っていない", { inputs: [{ state: "pending" }] }, "asked"],
    ["応答の途中", { talks: [talk({ state: { kind: "working", at: "2026-01-02T23:59:00.000Z" } })] }, "asked"],
    ["前の削除で未保存の変更が見つかっている", { empty: container(EMPTY, { unsaved: { changes: 0, commits: 0, stashes: 1, unknown: false } }) }, "unsaved"],
    ["会話を読めない", { unreadable: "local_messages.list" }, "unchecked"],
    ["会話の続きのページがある", { more: true }, "unchecked"],
    ["会話の一部が欠けている", { messages: [{ ...human, gap: true, gap_reason: "missing", body: null }] }, "unchecked"],
    ["マシンとつながっていない", { machine: { machine_id: MACHINE, state: "offline" } }, "unchecked"],
    ["会話がまだ届いていない", { talks: [] }, "unchecked"],
  ])("%sなら、削除を指示せず、残したことと理由を出す", async (_name, over, why) => {
    const { world, discard, kept } = open(over);
    await discard();
    expect(world.deletes).toEqual([]);
    expect(kept()?.dataset["notice"]).toBe(why);
  });

  it.each([
    [{ changes: 1, commits: 0, stashes: 0, unknown: false }, "unsaved"],
    [{ changes: 0, commits: 1, stashes: 0, unknown: false }, "unsaved"],
    [{ changes: 0, commits: 0, stashes: 1, unknown: false }, "unsaved"],
    [{ changes: 0, commits: 0, stashes: 0, unknown: true }, "unchecked"],
  ])("マシンが未保存の変更 %o を見つけて残したら、知らせを出し、もう一度は送らない", async (unsaved, why) => {
    const { world, poll, discard, kept, host } = open();
    await discard();
    world.empty = container(EMPTY, { state: "stopped", unsaved, updated_at: "2026-01-03T00:00:02.000Z" });
    await poll();
    expect(kept()?.dataset["notice"]).toBe(why);
    expect(kept()?.textContent).toContain("carul");
    expect(world.deletes).toEqual([EMPTY]);
    click(host.querySelector("[data-notice] button"));
    expect(kept()).toBeNull();
  });
});
