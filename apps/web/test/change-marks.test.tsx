// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, useContext, useEffect, useState } from "react";
import { FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { RESPONSE_TIMEOUT_MS } from "../src/offline/deadline.ts";
import { type SessionApprovals, useSessionApprovals } from "../src/screens/local/approval-panel.tsx";
import { type SessionFeed, SessionFeedContext, useSessionFeed } from "../src/screens/local/session-feed.ts";
import { RunTalkBody } from "../src/screens/local/run-talks.tsx";
import { SessionMessages } from "../src/screens/local/session-messages.tsx";
import { useSessionQueue } from "../src/screens/local/session-queue.ts";
import { ChangeMarksContext, ChangeMarksReader, createChangeMarks, useMarkedReload } from "../src/screens/shared/change-marks.ts";
import { PollingShownContext } from "../src/screens/shared/foreground-polling.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "../src/screens/shared/read.ts";
import { render, unmountAll } from "./support/render.tsx";

// 変化の印による読み直し（#3577。docs/nd-factory/detail/web-reload.md の「変化の印での読み直し」）。
// 作り物の API の中身と番号を変え、枠の一覧・承認待ち・キュー・カードが、いつ何を読むかを確かめる。会話は local-session.test.tsx で確かめる

type Row = Record<string, unknown>;
type Call = { readonly name: string; readonly items: readonly Row[] };
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const [PC1, PC2] = ["mch_01935b4e-7c2a-7d10-8f3e-00000000e201", "mch_01935b4e-7c2a-7d10-8f3e-00000000e202"] as const;
const [SES1, SES2] = ["ses_01935b4e-7c2a-7d10-8f3e-00000000e401", "ses_01935b4e-7c2a-7d10-8f3e-00000000e402"] as const;
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000b001";
const START = Date.parse("2026-01-03T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const second = 1_000;

type Numbers = { machines: number; containers: number; status: number; queues: number; approvals: number };
type Pc = { state: "marked" | "unmarked"; beatAt: number; numbers: Numbers; due: string | null; talks: Record<string, number>; cards: Record<string, { talk: number; usage: number; inputs: number; cards: number }> };
const pcOf = (container: string): Pc => ({ state: "marked", beatAt: START, numbers: { machines: 1, containers: 1, status: 1, queues: 1, approvals: 1 }, due: null, talks: { [container]: 1 }, cards: { [container]: { talk: 1, usage: 1, inputs: 1, cards: 1 } } });

const machineRow = (machine_id: string): Row => ({ machine_id, name: "acme-pc", state: "online", dev_container_input: true, last_heartbeat_at: iso(START), paused: false, places: [] });
const containerRow = (machine_id: string, session_id: string): Row => ({ machine_id, session_id, project_id: PROJECT, team_id: TEAM, repository: "acme/web", state: "running", step: null, instruction: null, problem: null, name: "開発", approvals_mark: "a" });
const approvalRow = (over: Row): Row => ({
  approval_id: "apr_01935b4e-7c2a-7d10-8f3e-00000000e501", gate: "design", project_id: PROJECT, organizer_id: null, organizer_title: null, issues: [], title: "設計の方針", estimate: null, state: "waiting", waiting_since: iso(START), version: 1,
  place: { machine_id: PC1, container_id: SES1, name: null }, ...over,
});
const talkRow = (machine_id: string, container_id: string): Row => ({
  machine_id, container_id, place: { name: container_id }, place_state: "unknown", session_id: `talk-${container_id}`, agent_id: null, parent_file_id: null, tool_use_id: null, name: "talk", role: "organizer",
  started_at: iso(START), last_chunk_at: iso(START), status: null, status_received_at: null, open_questions: [], state: null, continues: null,
});

/** 作り物の API。中身（rows）と番号（pcs）を別に持つので、番号の進まない変化も作れる */
function serverOf() {
  const server = {
    calls: [] as Call[],
    pcs: { [PC1]: pcOf(SES1), [PC2]: pcOf(SES2) } as Record<string, Pc>,
    machines: [machineRow(PC1), machineRow(PC2)],
    containers: [containerRow(PC1, SES1), containerRow(PC2, SES2)],
    talks: [talkRow(PC1, SES1), talkRow(PC2, SES2)],
    messages: [] as Row[],
    marks: "ok" as "ok" | "missing" | "broken",
    approvals: [] as Row[],
    // この回数だけ読めた後の承認の一覧を、失敗させる
    failApprovalsAfter: null as number | null,
  };
  const markOf = ({ machine_id, container_ids = [] }: { machine_id?: string; container_ids?: string[] }) => {
    const pc = server.pcs[machine_id ?? ""]!;
    if (pc.state === "unmarked") return { ok: true, item: { machine_id, state: "unmarked", last_heartbeat_at: null, conversations: [], sessions: container_ids.map((container_id) => ({ container_id, numbers: null })) } };
    return {
      ok: true,
      item: {
        machine_id, state: "marked", last_heartbeat_at: iso(pc.beatAt), numbers: { ...pc.numbers }, next_triage_due_at: pc.due,
        conversations: Object.entries(pc.talks).map(([container_id, number]) => ({ container_id, number })),
        sessions: container_ids.map((container_id) => ({ container_id, numbers: pc.cards[container_id] === undefined ? null : { ...pc.cards[container_id] } })),
      },
    };
  };
  const matches = (item: Row) => (row: Row) => (item["machine_id"] === undefined || row["machine_id"] === item["machine_id"]) && (item["container_id"] === undefined || row["container_id"] === item["container_id"]);
  const list = (items: Row[]) => ({ ok: true, items: structuredClone(items), next_cursor: null });
  const resultOf = (name: string, item: Row): unknown => {
    switch (name) {
      case "change_marks.get":
        return markOf(item);
      case "machines.list":
        return list(server.machines);
      case "session_containers.list":
        return list(server.containers.filter(matches(item)));
      case "local_sessions.list":
        return list(server.talks.filter(matches(item)));
      case "session_messages.list":
        return list(server.messages);
      case "approvals.list":
        return list(server.approvals);
      default:
        return list([]);
    }
  };
  const client = {
    call: async (name: string, items: readonly Row[]): Promise<ApiReply> => {
      server.calls.push({ name, items });
      const response = { kind: "response", retryAfter: null, date: iso(Date.now()), owner: SESSION } as const;
      if (name === "change_marks.get" && server.marks === "missing") return { ...response, status: 404, result: { ok: false, status: 0, reason: "response_invalid" } };
      if (name === "change_marks.get" && server.marks === "broken") return { ...response, status: 503, result: { ok: false, status: 503, reason: "unavailable" } as never };
      if (name === "approvals.list" && server.failApprovalsAfter !== null && (server.failApprovalsAfter -= 1) < 0) return { ...response, status: 503, result: { ok: false, status: 503, reason: "unavailable" } as never };
      return { ...response, status: 200, result: { ok: true, results: items.map((item) => resultOf(name, item)) as never } };
    },
  };
  return Object.assign(server, { client });
}
type Server = ReturnType<typeof serverOf>;

let isOnline = true;
const io = {
  online: () => isOnline,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => Date.now() },
} as unknown as ScreenIo;

let feed: SessionFeed;
const SOURCE = { teams: [{ team_id: TEAM, name: "acme" }], projects: [{ project_id: PROJECT, team_id: TEAM, name: "acme" }] } as never as { teams: []; projects: [] };

function Page({ server, isOn, online, children }: { server: Server; isOn: boolean; online: boolean; children?: ReactNode }) {
  const client = server.client as unknown as RouteClient<"R2">;
  const [marks] = useState(() => createChangeMarks({ client, clock: io.clock, online: () => isOnline }));
  return (
    <ChangeMarksContext value={marks}>
      <ChangeMarksReader isOn={isOn} online={online} />
      <Feed client={client} online={online}>
        {children}
      </Feed>
    </ChangeMarksContext>
  );
}
function Feed({ client, online, children }: { client: RouteClient<"R2">; online: boolean; children: ReactNode }) {
  feed = useSessionFeed({ client, io, online, ...SOURCE });
  return <SessionFeedContext value={feed}>{children}</SessionFeedContext>;
}

/** 期限のあるカードの一覧 */
function Card({ server, dueAt = null }: { server: Server; dueAt?: number | null }) {
  const [spec] = useState((): ReadSpec<"R17", Row[]> => ({ reads: [{ op: "setting_plans.list", item: { machine_id: PC1, session_id: SES1 } }], offline: "unreadable", returnTo: "/", select: (parts) => rowsOf<Row>(parts["setting_plans.list"]) }));
  const read = useScreenRead(spec, server.client as unknown as RouteClient<"R17">, io);
  useMarkedReload(read, { machineId: PC1, containerId: SES1, number: "cards", dueAt }, 5 * second, io);
  return null;
}
/** 会話を開いている間の代わり。印を 2 秒ごとに読ませる */
function Opened() {
  const marks = useContext(ChangeMarksContext);
  useEffect(() => marks.follow({ machineId: PC1, containerId: SES1, isConversation: true, numbersOf: () => null, wake: () => {} }), [marks]);
  return null;
}

/** 1 秒ずつ進める。まとめて進めると、React が読み直しの頼みを 1 つにまとめ、間隔ごとの読み直しの回数が分からない */
async function advance(ms: number): Promise<void> {
  const step = (length: number) => act(async () => void (await vi.advanceTimersByTimeAsync(length)));
  await step(0);
  for (let left = ms; left > 0; left -= second) await step(Math.min(left, second));
  await step(0);
}
function show(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}
/** 番号の進む一覧の読み出し。承認待ちの 30 秒ごとなど、印に替えないものは別に数える */
const LISTS = ["machines.list", "session_containers.list", "local_sessions.list", "session_queues.list", "session_messages.list", "setting_plans.list"];
const readsOf = (server: Server, names: readonly string[] = LISTS) => server.calls.filter(({ name }) => names.includes(name)).map(({ name, items }) => [name, ...items]);
const timesOf = (server: Server, name: string) => server.calls.filter((call) => call.name === name).length;

/** 開いた直後の読み直しが落ち着くまで進め、数え直す */
async function open(server: Server, { isOn = true, children }: { isOn?: boolean; children?: ReactNode } = {}) {
  const page = (online: boolean) => (
    <Page server={server} isOn={isOn} online={online}>
      {children}
    </Page>
  );
  const view = render(page(true));
  await advance(0);
  await advance(70 * second);
  server.calls.length = 0;
  return { ...view, setOnline: (next: boolean) => {
    isOnline = next;
    view.rerender(page(next));
  } };
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  isOnline = true;
  show("visible");
});
afterEach(() => {
  unmountAll();
  show("visible");
  vi.useRealTimers();
});

describe("番号が進んだものだけを読む", () => {
  it("番号が進まない間は、5 秒ごとに印を 1 回ずつ読むだけで、一覧もキューもカードも読まない", async () => {
    const server = serverOf();
    await open(server, { children: <Card server={server} /> });
    await advance(60 * second);
    expect(readsOf(server)).toEqual([]);
    expect(timesOf(server, "change_marks.get")).toBe(12);
    expect(server.calls.filter(({ name }) => name === "change_marks.get").every(({ items }) => items.length === 2)).toBe(true);
  });

  it("会話を開いている間は、印を 2 秒ごとに読む", async () => {
    const server = serverOf();
    await open(server, { children: <Opened /> });
    await advance(60 * second);
    expect(timesOf(server, "change_marks.get")).toBe(30);
  });

  it.each<[string, (server: Server) => void, unknown[]]>([
    ["machines", (server) => (server.pcs[PC1]!.numbers.machines += 1), ["machines.list", {}]],
    ["containers", (server) => (server.pcs[PC1]!.numbers.containers += 1), ["session_containers.list", { machine_id: PC1 }]],
    ["queues", (server) => (server.pcs[PC1]!.numbers.queues += 1), ["session_queues.list", { machine_id: PC1, session_id: SES1 }]],
    ["会話の番号", (server) => (server.pcs[PC1]!.talks[SES1]! += 1), ["local_sessions.list", { machine_id: PC1, container_id: SES1, state: "active" }]],
    ["cards", (server) => (server.pcs[PC1]!.cards[SES1]!.cards += 1), ["setting_plans.list", { machine_id: PC1, session_id: SES1 }]],
  ])("%s が 1 つ進むと、当たるものだけをすぐ読み、番号が止まったらもう 1 回だけ読む", async (_name, change, expected) => {
    const server = serverOf();
    await open(server, { children: <Card server={server} /> });
    change(server);
    await advance(5 * second);
    expect(readsOf(server)).toEqual([expected]);
    await advance(60 * second);
    expect(readsOf(server)).toEqual([expected, expected]);
  });

  it("読み直した会話の行は、ほかの PC の行を残したまま一覧に出る", async () => {
    const server = serverOf();
    await open(server);
    server.talks[0] = { ...server.talks[0], open_questions: ["toolu_1"] };
    server.pcs[PC1]!.talks[SES1]! += 1;
    await advance(5 * second);
    expect(feed.rows.map(({ row }) => [row.container_id, row.open_questions]).sort()).toEqual([[SES1, ["toolu_1"]], [SES2, []]]);
  });

  it("使った量だけが変わり続けても、会話の一覧は 1 分に 1 回までで、変わってから 1 分以内に新しくなる", async () => {
    const server = serverOf();
    await open(server);
    const changes: number[] = [];
    let slowest = 0;
    for (let at = 0; at < 180; at += 1) {
      if (at % 5 === 0) {
        changes.push(Date.now());
        server.talks[0] = { ...server.talks[0], status_received_at: iso(Date.now()) };
        server.pcs[PC1]!.numbers.status += 1;
      }
      await advance(second);
      const shown = Date.parse(feed.rows.find(({ row }) => row.container_id === SES1)?.row.status_received_at ?? iso(START));
      const unseen = changes.find((changed) => changed > shown);
      slowest = Math.max(slowest, unseen === undefined ? 0 : Date.now() - unseen);
    }
    expect(slowest).toBeLessThanOrEqual(60 * second);
    expect(timesOf(server, "local_sessions.list")).toBeLessThanOrEqual(3);
  });

  it("送った文は、送り先のセッションの番号が進んでも読み直す", async () => {
    const server = serverOf();
    server.messages = [{ machine_id: PC2, container_id: SES2, session_id: "talk", input_id: "inp_1", to: null, text: "次へ", state: "pending", dismissed: false, created_at: iso(START) }];
    const { host } = await open(server, { children: <SessionMessages client={server.client as unknown as RouteClient<"R17">} io={io} machineId={PC1} sessionId={SES1} returnTo="/" /> });
    expect(host.querySelector('[data-state="pending"]')).not.toBeNull();
    server.messages = [{ ...server.messages[0], state: "claimed" }];
    server.pcs[PC2]!.cards[SES2]!.inputs += 1;
    await advance(5 * second);
    expect(host.querySelector('[data-state="claimed"]')).not.toBeNull();
  });
});

describe("承認待ちと時刻で変わるもの", () => {
  it("承認待ちは、番号 approvals が進んでから 5 秒以内に読む", async () => {
    const server = serverOf();
    await open(server);
    // 30 秒ごとの読み直しの直後にそろえる
    await advance(30 * second);
    server.calls.length = 0;
    server.pcs[PC1]!.numbers.approvals += 1;
    await advance(5 * second);
    expect(timesOf(server, "approvals.list")).toBe(1);
    expect(readsOf(server)).toEqual([]);
  });

  it("オーガナイザーが捌く期限が過ぎたら、番号が進まなくても、5 秒以内に承認待ちを読む", async () => {
    const server = serverOf();
    await open(server);
    const due = Date.now() + 42 * second;
    server.pcs[PC1]!.due = iso(due);
    await advance(due - Date.now() - second);
    server.calls.length = 0;
    await advance(5 * second);
    expect(timesOf(server, "approvals.list")).toBe(1);
  });

  it("カードの期限が過ぎたら、番号が進まなくても、そのカードの一覧だけを読む", async () => {
    const server = serverOf();
    const due = START + 100 * second;
    await open(server, { children: <Card server={server} dueAt={due} /> });
    await advance(due - Date.now() - second);
    expect(readsOf(server)).toEqual([]);
    await advance(2 * second);
    expect(readsOf(server)).toEqual([["setting_plans.list", { machine_id: PC1, session_id: SES1 }]]);
  });

  it("PC がつながっているかは、一覧を読み直さなくても、印のハートビートの時刻から 10 分で決まる", async () => {
    const server = serverOf();
    await open(server);
    const stateOf = () => feed.machines.find(({ machine_id }) => machine_id === PC1)?.state;
    // 番号によらない読み直しが古い時刻の行を返しても、印の時刻で決める
    for (let at = 0; at < 12; at += 1) {
      server.pcs[PC1]!.beatAt = Date.now();
      await advance(60 * second);
    }
    expect(stateOf()).toBe("online");
    const last = server.pcs[PC1]!.beatAt;
    await advance(last + 599 * second - Date.now());
    expect(stateOf()).toBe("online");
    await advance(35 * second);
    expect(stateOf()).toBe("offline");
  });

  it("端末の時計が 20 分進んでいても、動いている PC を止まったと見せない", async () => {
    const server = serverOf();
    const { call } = server.client;
    server.client.call = async (name, items) => ({ ...(await call(name, items)), date: iso(Date.now() - 20 * 60 * second) }) as ApiReply;
    server.pcs[PC1]!.beatAt = START - 20 * 60 * second;
    await open(server);
    expect(feed.machines.find(({ machine_id }) => machine_id === PC1)?.state).toBe("online");
  });
});

describe("印が届かないとき", () => {
  const rename = (server: Server, name: string) => {
    server.containers[0] = { ...server.containers[0], name };
  };
  const nameShown = () => feed.containers.find(({ session_id }) => session_id === SES1)?.name;

  it("印を読めない状態が続いても、一覧もカードも 30 秒以内に新しくなる", async () => {
    const server = serverOf();
    await open(server, { children: <Card server={server} /> });
    server.marks = "broken";
    for (const name of ["一", "二", "三"]) {
      rename(server, name);
      server.calls.length = 0;
      await advance(30 * second);
      expect(nameShown()).toBe(name);
      expect(timesOf(server, "setting_plans.list")).toBeGreaterThanOrEqual(1);
    }
    // 印を読めたら、間隔ごとの読み直しをやめる
    server.marks = "ok";
    await advance(5 * second);
    server.calls.length = 0;
    await advance(60 * second);
    expect(readsOf(server)).toEqual([]);
  });

  it("つなぎが切れて戻ったら、戻った後の初めの印の読みで新しくなる", async () => {
    const server = serverOf();
    const { setOnline } = await open(server);
    setOnline(false);
    await advance(60 * second);
    rename(server, "切れている間の名前");
    server.pcs[PC1]!.numbers.containers += 1;
    server.calls.length = 0;
    setOnline(true);
    await advance(0);
    expect(timesOf(server, "change_marks.get")).toBe(1);
    expect(nameShown()).toBe("切れている間の名前");
  });

  it("番号の進まなかった変化も、5 分以内に出る", async () => {
    const server = serverOf();
    await open(server);
    rename(server, "番号を進め忘れた名前");
    await advance(200 * second);
    expect(nameShown()).toBe("開発");
    await advance(100 * second);
    expect(nameShown()).toBe("番号を進め忘れた名前");
  });

  it("読み直しに失敗したら、番号が進まなくても、次の回にもう一度読む", async () => {
    const server = serverOf();
    await open(server);
    const { call } = server.client;
    server.client.call = async (name, items) => (name === "session_containers.list" ? { kind: "network", owner: SESSION } : call(name, items));
    rename(server, "失敗の後の名前");
    server.pcs[PC1]!.numbers.containers += 1;
    await advance(15 * second);
    expect(nameShown()).toBe("開発");
    server.client.call = call;
    await advance(5 * second);
    expect(nameShown()).toBe("失敗の後の名前");
  });

  it("印がまだ無い PC の分だけを 5 秒ごとに読み、ほかの PC は番号が進んだときだけ読む", async () => {
    const server = serverOf();
    server.pcs[PC1]!.state = "unmarked";
    await open(server);
    await advance(20 * second);
    expect(readsOf(server, ["session_containers.list"])).toEqual(Array(4).fill(["session_containers.list", { machine_id: PC1 }]));
    expect(readsOf(server, ["local_sessions.list"])).toEqual(Array(4).fill(["local_sessions.list", { state: "active", machine_id: PC1 }]));
    expect(readsOf(server, ["session_queues.list"])).toEqual(Array(2).fill(["session_queues.list", { machine_id: PC1, session_id: SES1 }]));
  });

  it("印を読む操作が無い API では、すべてを今の間隔で読む", async () => {
    const server = serverOf();
    server.marks = "missing";
    await open(server, { children: <Card server={server} /> });
    await advance(20 * second);
    expect(LISTS.map((name) => timesOf(server, name))).toEqual([4, 4, 4, 2, 0, 4]);
    expect(timesOf(server, "change_marks.get")).toBe(0);
  });
});

describe("見えていないページ", () => {
  it("隠れている間は何も読まず、見えたらすぐ印を 1 回読み、変わった一覧だけを読む", async () => {
    const server = serverOf();
    await open(server, { children: <Card server={server} /> });
    show("hidden");
    await advance(120 * second);
    expect(server.calls).toEqual([]);
    server.pcs[PC1]!.numbers.containers += 1;
    show("visible");
    await advance(0);
    expect(timesOf(server, "change_marks.get")).toBe(1);
    expect(readsOf(server)).toEqual([["session_containers.list", { machine_id: PC1 }]]);
  });

  it("裏で頼みを待つ一覧だけは、readHidden で印を読み、番号が進んだときに起こす", async () => {
    const server = serverOf();
    const marks = createChangeMarks({ client: server.client as unknown as RouteClient<"R2">, clock: io.clock, online: () => true });
    marks.setOn(true);
    const woken: string[] = [];
    const follow = (name: string, isHiddenToo: boolean) => marks.follow({ machineId: PC1, containerId: SES1, isHiddenToo, numbersOf: ({ sessions }) => ({ cards: String(sessions[0]?.numbers?.cards) }), rules: { cards: { recheck: false } }, wake: () => void woken.push(name) });
    follow("頼みを待つ一覧", true);
    follow("ほかの一覧", false);
    await marks.readHidden();
    woken.length = 0;
    await marks.readHidden();
    expect(woken).toEqual([]);
    server.pcs[PC1]!.cards[SES1]!.cards += 1;
    await marks.readHidden();
    expect(woken).toEqual(["頼みを待つ一覧"]);
  });
});

// サーバーは、読まれてから 60 秒の間だけ、開いている実行の続きを PC に送らせる
// 現状固定。#3816 で createChangeMarks を分ける前の振る舞いを、部品だけを動かして確かめる
describe("印を読む部品だけを動かす", () => {
  type Answer = { state?: "marked"; numbers?: Record<string, number>; status?: number; isDown?: boolean; isRemoved?: boolean };
  const markOf = ({ numbers }: Answer) => ({ ok: true, item: { machine_id: PC1, state: "marked", last_heartbeat_at: iso(START), numbers: { approvals: 1 }, next_triage_due_at: null, conversations: Object.entries(numbers ?? {}).map(([container_id, number]) => ({ container_id, number })), sessions: [] } });

  /** 答えを差し替えられる API につないだ部品。番号は conversations の行の名前で見る */
  function bare(first: Answer) {
    const api = { answer: first, gate: Promise.resolve(), calls: 0 };
    const call = async () => {
      api.calls += 1;
      const { answer } = api;
      await api.gate;
      if (answer.isDown) throw new Error("down");
      if (answer.status !== undefined) return { kind: "response", status: answer.status, date: null, result: { ok: false, status: answer.status, reason: "unavailable" } };
      return { kind: "response", status: 200, date: null, result: { ok: true, results: [answer.isRemoved ? { ok: false, status: 404, reason: "not_found" } : markOf(answer)] } };
    };
    const marks = createChangeMarks({ client: { call } as never, clock: io.clock, online: () => isOnline });
    marks.setMachines([PC1]);
    marks.setOn(true);
    const woken: (readonly string[] | null)[] = [];
    const follow = (over: Partial<Parameters<typeof marks.follow>[0]> = {}) =>
      marks.follow({ machineId: PC1, numbersOf: ({ conversations }) => Object.fromEntries(conversations.map(({ container_id, number }) => [container_id, String(number)])), wake: (names) => void woken.push(names), ...over });
    return { api, marks, woken, follow };
  }

  it("番号が消えたら 2 回起こして忘れ、同じ番号でまた現れたら起こす", async () => {
    const { api, marks, woken, follow } = bare({ numbers: { a: 1 } });
    follow();
    const stop = marks.start();
    await advance(10 * second);
    expect(woken).toEqual([["a"]]);
    api.answer = { numbers: {} };
    await advance(15 * second);
    expect(woken).toEqual([["a"], ["a"], ["a"]]);
    api.answer = { numbers: { a: 1 } };
    await advance(15 * second);
    expect(woken).toHaveLength(5);
    stop();
  });

  it("間を空けて読む番号は、1 回分待ち、前に読んでから決めた長さがたつまで起こさない", async () => {
    const { api, marks, woken, follow } = bare({ numbers: { a: 1 } });
    const stop = marks.start();
    await advance(1 * second);
    follow({ rules: { a: { gapMs: 30 * second } } });
    api.answer = { numbers: { a: 2 } };
    await advance(29 * second);
    expect(woken).toEqual([]);
    await advance(3 * second);
    expect(woken).toEqual([["a"]]);
    stop();
  });

  it.each([
    ["答えが 401", { status: 401 }, [null]],
    ["答えが 503", { status: 503 }, []],
    ["つながらない", { isDown: true }, []],
  ] as const)("%sなら読めない時刻を残し、401 のときだけすぐすべてを起こす。読めたら時刻を消す", async (_name, answer, expected) => {
    const { api, marks, woken, follow } = bare({});
    follow();
    const stop = marks.start();
    await advance(1 * second);
    expect(marks.failingSince()).toBeNull();
    api.answer = answer;
    await advance(5 * second);
    expect(marks.failingSince()).not.toBeNull();
    expect(woken).toEqual(expected);
    api.answer = {};
    await advance(5 * second);
    expect(marks.failingSince()).toBeNull();
    stop();
  });

  it("裏の読みが失敗したら、裏でも起こすものだけをすべて起こす。401 でもほかは起こさない", async () => {
    const { marks, woken, follow } = bare({ status: 401 });
    follow({ isHiddenToo: true });
    follow({ wake: () => void woken.push(["ほか"]) });
    await marks.readHidden();
    expect(woken).toEqual([null]);
  });

  it("裏の読みで印の無い PC になったら、番号を忘れる", async () => {
    const { api, marks, woken, follow } = bare({ numbers: { a: 1 } });
    follow({ isHiddenToo: true, rules: { a: { recheck: false } } });
    await marks.readHidden();
    expect(woken).toEqual([["a"]]);
    api.answer = { isRemoved: true };
    await marks.readHidden();
    expect(marks.isInterval(PC1)).toBe(true);
    expect(marks.markOf(PC1)).toMatchObject({ state: "unmarked", sessions: [] });
    api.answer = { numbers: { a: 1 } };
    await marks.readHidden();
    expect(woken).toEqual([["a"], ["a"]]);
  });

  it("見切った読み出しの答えが後から届いても使わない", async () => {
    const { api, marks, follow } = bare({ numbers: { a: 1 } });
    let arrive = () => {};
    api.gate = new Promise<void>((resolve) => (arrive = resolve));
    follow();
    const stop = marks.start();
    await advance(second);
    vi.setSystemTime(Date.now() + RESPONSE_TIMEOUT_MS);
    expect(api.calls).toBe(1);
    Object.assign(api, { answer: { numbers: { b: 2 } }, gate: Promise.resolve() });
    show("hidden");
    show("visible");
    await advance(0);
    expect(api.calls).toBe(2);
    arrive();
    await advance(0);
    expect(marks.markOf(PC1)?.conversations).toEqual([{ container_id: "b", number: 2 }]);
    stop();
  });

  it("Off にすると、読んだ印・読めない時刻・見ている番号を忘れ、知らせる", async () => {
    const { marks, woken, follow } = bare({ numbers: { a: 1 } });
    follow({ isHiddenToo: true, rules: { a: { recheck: false } } });
    await marks.readHidden();
    const told = vi.fn();
    const leave = marks.subscribe(told);
    expect(marks.approvals()).toBe(`${PC1}:1+0`);
    marks.setOn(true);
    expect(told).not.toHaveBeenCalled();
    marks.setOn(false);
    expect(told).toHaveBeenCalledTimes(1);
    expect([marks.markOf(PC1), marks.failingSince(), marks.approvals(), marks.beats(), marks.isInterval()]).toEqual([null, null, null, "", true]);
    leave();
    marks.setOn(true);
    await marks.readHidden();
    expect(told).toHaveBeenCalledTimes(1);
    expect(woken).toEqual([["a"], ["a"]]);
  });

  it("一覧から外れた PC の印は、見ている読み出しがある間だけ残す", async () => {
    const { marks, follow } = bare({ numbers: { a: 1 } });
    await marks.readHidden();
    const leave = follow();
    marks.setMachines([]);
    expect(marks.markOf(PC1)).not.toBeNull();
    leave();
    marks.setMachines([]);
    expect(marks.markOf(PC1)).toBeNull();
  });
});

describe("開いている実行", () => {
  const TALK = "0b6c1f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
  const queueOf = (endedAt: string | null) =>
    ({ runs: [], talks: [{ form: "secretary", session: TALK, steps: ["build"], started_at: iso(START), ended_at: endedAt, keep_until: null, transcript: true, fallback: null }] }) as never;
  const Talk = ({ server, endedAt = null }: { server: Server; endedAt?: string | null }) => (
    <RunTalkBody client={server.client as never} place={{ machine_id: PC1, session_id: SES1 }} queue={queueOf(endedAt)} talk={TALK} search="" halted={false} nowMs={START} />
  );
  function Detail({ server }: { server: Server }) {
    useSessionQueue(server.client as never, PC1, SES1, "?panel=run&repo=acme/web&issue=7");
    return null;
  }

  it("終わっていない実行の会話は、本文が届いたら 2 秒以内に、届かなくても 30 秒ごとに読む", async () => {
    const server = serverOf();
    await open(server, { children: <Talk server={server} /> });
    await advance(120 * second);
    expect(timesOf(server, "run_talk_messages.list")).toBe(4);
    server.calls.length = 0;
    server.pcs[PC1]!.cards[SES1]!.talk += 1;
    await advance(2 * second);
    expect(timesOf(server, "run_talk_messages.list")).toBe(1);
  });

  it("終わった実行の会話は、番号が進まない間は読まない", async () => {
    const server = serverOf();
    await open(server, { children: <Talk server={server} endedAt={iso(START)} /> });
    await advance(120 * second);
    expect(timesOf(server, "run_talk_messages.list")).toBe(0);
  });

  it("実行の詳細を開いている間だけ、キューを 30 秒ごとに読む", async () => {
    const server = serverOf();
    await open(server, { children: <Detail server={server} /> });
    await advance(120 * second);
    expect(timesOf(server, "session_queues.list")).toBe(4);
  });
});

// 1 要求で指せる会話は、PC 1 台につき 8 つまで（#3792）
describe("印の上限の 8 つより多くの会話を開いている間", () => {
  const TALK = "0b6c1f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
  const TABS = Array.from({ length: 10 }, (_, at) => `ses_01935b4e-7c2a-7d10-8f3e-0000000f${String(at).padStart(4, "0")}`);
  const LAST = TABS[9]!;
  const queue = { runs: [], talks: [{ form: "secretary", session: TALK, steps: ["build"], started_at: iso(START), ended_at: iso(START), keep_until: null, transcript: true, fallback: null }] } as never;
  function CardOf({ server, id }: { server: Server; id: string }) {
    const [spec] = useState((): ReadSpec<"R17", Row[]> => ({ reads: [{ op: "setting_plans.list", item: { machine_id: PC1, session_id: id } }], offline: "unreadable", returnTo: "/", select: (parts) => rowsOf<Row>(parts["setting_plans.list"]) }));
    useMarkedReload(useScreenRead(spec, server.client as unknown as RouteClient<"R17">, io), { machineId: PC1, containerId: id, number: "cards" }, 5 * second, io);
    return null;
  }
  // 会話の本文と、カードの一覧を持つタブ。選んでいるタブだけが見えている
  const Tabs = ({ server, selected }: { server: Server; selected: readonly string[] }) =>
    TABS.map((id) => (
      <PollingShownContext key={id} value={selected.includes(id)}>
        <RunTalkBody client={server.client as never} place={{ machine_id: PC1, session_id: id }} queue={queue} talk={TALK} search="" halted={false} nowMs={START} />
        <CardOf server={server} id={id} />
      </PollingShownContext>
    ));
  async function openTabs(selected: readonly string[], isOn = true) {
    const server = serverOf();
    for (const id of TABS) server.pcs[PC1]!.cards[id] = { talk: 1, usage: 1, inputs: 1, cards: 1 };
    const page = (now: readonly string[]) => (
      <Page server={server} isOn={isOn} online>
        <Tabs server={server} selected={now} />
      </Page>
    );
    const view = render(page(selected));
    await advance(70 * second);
    server.calls.length = 0;
    return { server, select: (next: readonly string[]) => view.rerender(page(next)) };
  }
  const markedIn = (server: Server) => server.calls.filter(({ name }) => name === "change_marks.get").map(({ items }) => items.find((item) => item["machine_id"] === PC1)!["container_ids"] as string[]);
  const readsFor = (server: Server, name: string, id: string) => server.calls.filter((call) => call.name === name && call.items[0]!["session_id"] === id).length;

  it("選んでいる会話は、最後に開いたタブでも印を読む対象に入り、本文が届いたときだけ読む", async () => {
    const { server } = await openTabs([LAST]);
    await advance(20 * second);
    expect(markedIn(server).every((ids) => ids.includes(LAST))).toBe(true);
    expect(readsFor(server, "run_talk_messages.list", LAST)).toBe(0);
    server.pcs[PC1]!.cards[LAST]!.talk += 1;
    await advance(2 * second);
    expect(readsFor(server, "run_talk_messages.list", LAST)).toBe(1);
  });

  it("1 要求の会話は 8 つまでで、印の読みは 1 ページに 1 系統のままである", async () => {
    const { server } = await openTabs([LAST]);
    await advance(20 * second);
    expect(markedIn(server)).toHaveLength(10);
    expect(markedIn(server).every((ids) => ids.length === 8)).toBe(true);
  });

  it("こぼれた会話は、本文もカードの一覧も、トグルが Off のときと同じ間隔で読み直す", async () => {
    // すべてのタブが見えていて、2 つがこぼれる
    const counts = async (isOn: boolean) => {
      const { server } = await openTabs(TABS, isOn);
      await advance(20 * second);
      const last = markedIn(server).at(-1) ?? [];
      const reads = new Map(TABS.map((id) => [id, [readsFor(server, "run_talk_messages.list", id), readsFor(server, "setting_plans.list", id)]]));
      unmountAll();
      return { reads, spilled: TABS.filter((id) => !last.includes(id)) };
    };
    const off = await counts(false);
    const on = await counts(true);
    expect(off.reads.get(LAST)).toEqual([10, 4]);
    expect(on.spilled).toHaveLength(2);
    for (const id of TABS) expect(on.reads.get(id)).toEqual(on.spilled.includes(id) ? off.reads.get(id) : [0, 0]);
  });

  it("タブを選び直すと、次の回から選んだ会話が対象に入り、背面の間に届いた本文も読む", async () => {
    const { server, select } = await openTabs([TABS[0]!]);
    await advance(2 * second);
    expect(markedIn(server).at(-1)).not.toContain(LAST);
    server.pcs[PC1]!.cards[LAST]!.talk += 1;
    server.calls.length = 0;
    select([LAST]);
    await advance(2 * second);
    expect(markedIn(server)).toHaveLength(1);
    expect(markedIn(server)[0]).toContain(LAST);
    expect(readsFor(server, "run_talk_messages.list", LAST)).toBeGreaterThan(0);
  });

  it("送り先が上限より多い文の一覧は、今の間隔で読み直す", async () => {
    const server = serverOf();
    server.messages = TABS.map((container_id, at) => ({ machine_id: PC1, container_id, session_id: "talk", input_id: `inp_${at}`, to: null, text: "次へ", state: "pending", dismissed: false, created_at: iso(START) }));
    await open(server, { children: <SessionMessages client={server.client as unknown as RouteClient<"R17">} io={io} machineId={PC1} sessionId={SES1} returnTo="/" /> });
    await advance(20 * second);
    expect(timesOf(server, "session_messages.list")).toBe(4);
  });
});

it("トグル change_marks の既定は On である。フロントの全体が既定の値で印を使うことは、idle-hour.test.tsx が確かめる", () => {
  expect(FEATURE_FLAGS.change_marks.defaultValue).toBe(true);
});

describe("会話の回答待ちの一覧", () => {
  const FRAME = { failed: false, reload: () => {}, projectNames: new Map(), projectTeams: new Map([[PROJECT, TEAM]]), teams: null, role: () => null } as unknown as FrameState;
  let seen: SessionApprovals;
  function Waiting({ server }: { server: Server }) {
    const [session] = useState({ machine_id: PC1, container_id: SES1 } as never);
    seen = useSessionApprovals({ client: server.client as unknown as RouteClient<"R17">, io, frame: FRAME, session, hiddenToo: true });
    return null;
  }
  const openWaiting = async (isOn: boolean) => {
    const server = serverOf();
    await open(server, { isOn, children: <Waiting server={server} /> });
    return server;
  };

  // 枠も同じ一覧を 30 秒ごとに読むので、重ねて読むと 2 倍になる
  it.each([
    ["On", true, 4],
    ["Off", false, 8],
  ])("トグルが %s のとき、変わらない 2 分に承認の一覧を読む回数", async (_name, isOn, times) => {
    const server = await openWaiting(isOn);
    await advance(120 * second);
    expect(timesOf(server, "approvals.list")).toBe(times);
  });

  it("枠の一覧でこの会話の依頼が増えるか中身が変わったら読み直す", async () => {
    const server = await openWaiting(true);
    server.approvals = [approvalRow({ answerable: false })];
    server.pcs[PC1]!.numbers.approvals += 1;
    await advance(10 * second);
    expect([seen.asks.length, seen.waiting.length]).toEqual([1, 0]);
    server.approvals = [approvalRow({ answerable: true })];
    server.pcs[PC1]!.numbers.approvals += 1;
    await advance(10 * second);
    expect([seen.asks.length, seen.waiting.length]).toEqual([1, 1]);
  });

  it("読み直しに失敗したら、枠の一覧が変わらなくても、次の 30 秒で読む", async () => {
    const server = await openWaiting(true);
    server.approvals = [approvalRow({ answerable: true })];
    server.pcs[PC1]!.numbers.approvals += 1;
    // 枠が読めた後の、この会話の読み出しだけを失敗させる
    server.failApprovalsAfter = 1;
    await advance(10 * second);
    expect(seen.waiting).toEqual([]);
    server.failApprovalsAfter = null;
    await advance(35 * second);
    expect(seen.waiting.length).toBe(1);
  });
});

describe("トグル change_marks が Off の間", () => {

  it("印を読まず、一覧とカードを 5 秒ごと、キューを 10 秒ごと、承認待ちを 30 秒ごとに読む", async () => {
    const server = serverOf();
    await open(server, { isOn: false, children: <Card server={server} /> });
    await advance(60 * second);
    expect(LISTS.map((name) => timesOf(server, name))).toEqual([12, 12, 12, 6, 0, 12]);
    expect(timesOf(server, "approvals.list")).toBe(2);
    expect(timesOf(server, "change_marks.get")).toBe(0);
    expect(readsOf(server, ["session_containers.list"])[0]).toEqual(["session_containers.list", {}]);
  });
});
