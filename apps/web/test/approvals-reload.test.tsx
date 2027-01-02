// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { RELOAD_INTERVAL_MS } from "../src/offline/sync.ts";
import { type SessionFeed, SessionFeedContext, useSessionFeed } from "../src/screens/local/session-feed.ts";
import { type ProjectsSource, WaitingSide } from "../src/screens/waiting-list.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";

// 承認待ちの読み直し（#2290。web-reload.md の「承認待ちの読み直し」）。枠が 5 秒ごとに読む一覧の値が変わったときだけ、
// approvals.list を間隔を待たずに読み直す

type Row = Record<string, unknown>;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e202";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000e301";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000e401";
const AT = "2026-01-02T05:00:00.000Z";

const io = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;

const APPROVAL: Row = {
  approval_id: "apr_01935b4e-7c2a-7d10-8f3e-00000000e501", gate: "design", project_id: PROJECT, organizer_id: null, organizer_title: null, issues: [], title: "設計の方針", estimate: null, state: "waiting", waiting_since: AT, version: 1,
  place: { machine_id: MACHINE, container_id: CONTAINER, repository: "acme/web" }, answerable: true, triaged_by: null,
};

// mark は session_containers.list の値。null は、値を返さない前の版の API
function world(mark: string | null) {
  const now = { mark, approvals: [] as Row[] };
  const calls: string[] = [];
  const itemsOf = (name: string): Row[] => {
    if (name === "machines.list") return [{ machine_id: MACHINE, name: "acme-pc", state: "online", dev_container_input: true, last_heartbeat_at: AT, paused: false, places: [] }];
    if (name === "session_containers.list")
      return [{ machine_id: MACHINE, session_id: CONTAINER, project_id: PROJECT, repository: "acme/web", branch: null, name: "作業", short_id: null, repository_facts: null, consultation: null, state: "running", step: null, problem: null, unsaved: null, continued_run: null, dismissed_runs: [], dismissed_items: [], created_at: AT, updated_at: AT, ...(now.mark === null ? {} : { approvals_mark: now.mark }) }];
    return name === "approvals.list" ? now.approvals : [];
  };
  const client = {
    call: async (name: string, items: Row[]): Promise<ApiReply> => {
      calls.push(name);
      return { kind: "response", status: 200, result: { ok: true, results: items.map(() => ({ ok: true, items: itemsOf(name), next_cursor: null })) as never }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R2"> & RouteClient<"R16">;
  return { now, client, reads: () => calls.filter((name) => name === "approvals.list").length };
}

let feed: SessionFeed | null = null;

function Probe({ client, side }: { client: RouteClient<"R2"> & RouteClient<"R16">; side: boolean }) {
  const [source] = useState(() => ({ client, io, online: true, teams: [{ team_id: TEAM, name: "acme" }], projects: [{ project_id: PROJECT, team_id: TEAM }] }));
  const [projects] = useState<ProjectsSource>(() => async () => ({ kind: "ok", items: [{ project_id: PROJECT, team_id: TEAM, name: "acme" }] }) as never);
  const current = useSessionFeed(source);
  feed = current;
  return side ? (
    <SessionFeedContext value={current}>
      <WaitingSide client={client} io={io} projects={projects} />
    </SessionFeedContext>
  ) : null;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await act(async () => Promise.resolve());
}
async function pass(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await settle();
}
const rows = (host: HTMLElement) => host.querySelectorAll('[data-section="waiting"] [data-row]').length;
const show = (visibility: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { value: visibility, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  feed = null;
});
afterEach(() => {
  unmountAll();
  Reflect.deleteProperty(document, "visibilityState");
  vi.useRealTimers();
});

describe("承認待ちの読み直し", () => {
  it("依頼が人へ出て値が変わると、見えているページの一覧に 5 秒以内に行が出て、答えて値が変わると 5 秒以内に消える", async () => {
    const w = world("a");
    const { host } = render(<Probe client={w.client} side />);
    await settle();
    await pass(5_000);
    expect(rows(host)).toBe(0);
    Object.assign(w.now, { mark: "b", approvals: [APPROVAL] });
    await pass(5_000);
    expect(rows(host)).toBe(1);
    expect(feed?.bell).toHaveLength(1);
    Object.assign(w.now, { mark: "a", approvals: [] });
    await pass(5_000);
    expect(rows(host)).toBe(0);
  });

  it("値が変わった直後の読み直しに行がまだ無くても、30 秒ごとの読み直しを待たず、5 秒後にもう 1 回だけ読み直して行を出す", async () => {
    const w = world("a");
    const { host } = render(<Probe client={w.client} side />);
    await settle();
    // 索引の遅れ: 値は変わったが、一覧にはまだ行が無い
    w.now.mark = "b";
    await pass(5_000);
    expect(rows(host)).toBe(0);
    w.now.approvals = [APPROVAL];
    const before = w.reads();
    await pass(5_000);
    expect(rows(host)).toBe(1);
    // 枠と一覧が 1 回ずつ
    expect(w.reads()).toBe(before + 2);
    await pass(5_000);
    expect(w.reads()).toBe(before + 2);
  });

  it("値が変わらない間に approvals.list を読む回数は、値を返さない API と同じ（30 秒ごと）", async () => {
    const counts: number[] = [];
    for (const mark of ["a", null]) {
      const w = world(mark);
      render(<Probe client={w.client} side />);
      await settle();
      const first = w.reads();
      for (let i = 0; i < 12; i++) await pass(5_000);
      counts.push(w.reads() - first);
      unmountAll();
    }
    // 枠と一覧が、それぞれ 60 秒に 2 回
    expect(counts).toEqual([4, 4]);
  });

  it("値を返さない API では、30 秒ごとの読み直しで行が出る", async () => {
    const w = world(null);
    const { host } = render(<Probe client={w.client} side />);
    await settle();
    w.now.approvals = [APPROVAL];
    await pass(RELOAD_INTERVAL_MS - 5_000);
    expect(rows(host)).toBe(0);
    await pass(5_000);
    expect(rows(host)).toBe(1);
  });

  it("見えていないページは値を見に行かないが、頼まれたら 1 回だけ読み直して行を出す", async () => {
    const w = world("a");
    const { host } = render(<Probe client={w.client} side />);
    await settle();
    act(() => show("hidden"));
    Object.assign(w.now, { mark: "b", approvals: [APPROVAL] });
    const before = w.reads();
    await pass(RELOAD_INTERVAL_MS * 2);
    expect(w.reads()).toBe(before);
    act(() => feed?.reloadApprovals());
    await settle();
    expect(w.reads()).toBe(before + 1);
    expect(rows(host)).toBe(1);
  });
});
