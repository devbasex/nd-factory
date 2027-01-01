// @vitest-environment jsdom
import type * as coreLog from "@nd-factory/core/log";
import { inputMark } from "@nd-factory/contracts/hook-notice";
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { act, type ContextType, type ReactNode, useEffect, useState } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient, RouteScreenProps, ScreenIo } from "../src/app/operations.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { LocalSession, LocalSessionScreen } from "../src/screens/local/local-session.tsx";
import { markOf } from "../src/screens/local/local-session-chat.tsx";
import { createI18n } from "../src/i18n/context.ts";
import type { BellItem } from "../src/screens/frame/bell-items.ts";
import { type DockPlaces, NO_PLACES } from "../src/screens/frame/dock-places.ts";
import { DockPanelsContext, HostSlot, usePanelHosts } from "../src/screens/frame/panel-hosts.tsx";
import { PROGRESS_CLOSED_KEY } from "../src/screens/local/progress-pane.ts";
import { type TalkRequest, TalkRequestContext } from "../src/screens/frame/talk-request.ts";
import { WatchMachineContext } from "../src/screens/shared/machine-messages.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { ChangeMarksContext, ChangeMarksReader, createChangeMarks } from "../src/screens/shared/change-marks.ts";
import { RESPONSE_TIMEOUT_MS } from "../src/offline/deadline.ts";
import { CACHE_WAIT_MS } from "../src/screens/local/session-cache.ts";
import { forgetFrontFailures, frontFailures } from "../src/offline/front-failures.ts";
import { BODY_STALL_MS } from "../src/screens/local/body-watch.ts";
import { createTranscriptEngine, type WorkerRequest } from "../src/transcript/engine.ts";
import type { WorkerLike } from "../src/transcript/use-transcript.ts";
import { useTranscript, type UseTranscript } from "../src/transcript/use-transcript.ts";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { capacityTextOf, capacityWords, refusedAtLimit } from "./support/capacity.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";
import { digested } from "./support/screen-io.ts";

// フロントのログの警告。書いたものを確かめるために、書く代わりにためる
const warned = vi.hoisted<unknown[][]>(() => []);
vi.mock("@nd-factory/core/log", async (original) => {
  const actual = await original<typeof coreLog>();
  return { ...actual, createLogger: (...args: Parameters<typeof coreLog.createLogger>) => ({ ...actual.createLogger(...args), warn: (...line: unknown[]) => void warned.push(line) }) };
});

// R17 手元の会話（#399 の受け入れ条件 3・4）。チャンクを返す作り物のクライアントで、末尾から読み、2 秒ごとに足すことを確かめる

type Row = Record<string, unknown>;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const FRAME: FrameState = { projectNames: new Map(), projectTeams: null, teams: null, role: () => "unknown" };
const encoder = new TextEncoder();

const reply = (first: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [first] as never }, retryAfter: null, date: null, owner: SESSION });

const io = (online = true, device: ScreenDevice | null = null): ScreenIo =>
  ({
    online: () => online,
    readTime: async () => null,
    device,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => Date.now() },
  }) as unknown as ScreenIo;

const human = (n: number) => JSON.stringify({ type: "user", uuid: `u-${n}`, timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: `発言 ${n}` } });

type Chunk = { seq: number; file_id: string; offset: number; length: number; read_at: string; gap: boolean; gap_reason: string | null; body: string | null };

// 行を 1 行 1 チャンクにする。連番は seqFrom から、オフセットは offset から続ける
function chunks(lines: readonly string[], seqFrom: number, offset = 0, fileId = "0123456789abcdef-0"): Chunk[] {
  let at = offset;
  return lines.map((line, i) => {
    const bytes = encoder.encode(`${line}\n`);
    const chunk: Chunk = { seq: seqFrom + i, file_id: fileId, offset: at, length: bytes.length, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: Buffer.from(bytes).toString("base64") };
    at += bytes.length;
    return chunk;
  });
}

const sessionRow = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  container_id: "dev-0",
  place: { name: "dev-0" },
  place_state: "running",
  session_id: "organizer-1",
  agent_id: null,
  parent_file_id: null,
  tool_use_id: null,
  name: "acme-organizer",
  role: "organizer",
  started_at: "2026-01-02T00:00:00.000Z",
  last_chunk_at: "2026-01-02T00:00:00.000Z",
  status: null,
  status_received_at: null,
  open_questions: [],
  ...over,
});
const machineRow = (over: Row = {}): Row => ({ machine_id: MACHINE, name: "acme-pc", state: "online", last_heartbeat_at: "2026-01-02T00:00:00.000Z", dev_container_input: true, ...over });

type World = {
  main: Chunk[];
  // 同じマシンのほかの会話
  others: Row[];
  agent: Record<string, Chunk[]>;
  session: Row | null;
  agents: Row[];
  machine: Row;
  status: number;
  calls: { name: string; item: Row }[];
  inputs: Row[];
  // 文の作成を拒む理由。拒まなければ無い
  createRejected?: string;
  // 真なら、カーソルを付けた古い方への読み出しを 500 で返す
  olderFails?: boolean;
  // 操作ごとに決めた返事。あれば、下の作り物の返事より先に返す
  replies?: Record<string, (item: Row) => unknown>;
};

function worldOf(over: Partial<World> = {}): World {
  return { main: [], others: [], agent: {}, session: sessionRow(), agents: [], machine: machineRow(), status: 200, calls: [], inputs: [], ...over };
}

// local_messages.list の向きとカーソルの読み方（サーバーと同じ。limit か 50 チャンクで切る）
function page(source: readonly Chunk[], item: Row): unknown {
  const direction = item["direction"] ?? "newer";
  const cursor = typeof item["cursor"] === "string" ? Number(item["cursor"]) : null;
  const limit = Math.min(typeof item["limit"] === "number" ? item["limit"] : 50, 50);
  if (direction === "older") {
    const pool = cursor === null ? source : source.filter((c) => c.seq < cursor);
    const items = pool.slice(-limit);
    return { ok: true, items, next_cursor: pool.length > limit ? String(items[0]!.seq) : null };
  }
  const pool = cursor === null ? source : source.filter((c) => c.seq > cursor);
  const items = pool.slice(0, limit);
  return { ok: true, items, next_cursor: pool.length > limit ? String(items.at(-1)!.seq) : null };
}

function clientOf(world: World) {
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      const item = items[0]!;
      world.calls.push({ name, item });
      const decided = world.replies?.[name];
      if (decided !== undefined) return reply(await decided(item));
      if (world.status !== 200 && name === "local_sessions.list") return reply({ ok: false, status: world.status });
      switch (name) {
        case "machines.list":
          return reply({ ok: true, items: [world.machine], next_cursor: null });
        case "local_sessions.list": {
          if (item["session_id"] === undefined) return reply({ ok: true, items: world.session === null ? [] : [world.session, ...world.others], next_cursor: null });
          return reply({ ok: true, items: world.session === null ? [] : [world.session, ...world.agents], next_cursor: null });
        }
        case "local_messages.list": {
          if (world.olderFails === true && item["direction"] === "older" && item["cursor"] !== undefined) return reply({ ok: false, status: 500 });
          const agent = item["agent_id"];
          return reply(page(typeof agent === "string" ? (world.agent[agent] ?? []) : world.main, item));
        }
        case "local_inputs.list":
          return reply({ ok: true, items: world.inputs, next_cursor: null });
        case "local_inputs.create": {
          if (world.createRejected !== undefined) return reply({ ok: false, status: 409, reason: world.createRejected });
          if (item["question_id"] !== null && !((world.session?.["open_questions"] ?? []) as unknown[]).includes(item["question_id"])) return reply({ ok: false, status: 409, reason: "question_closed" });
          const input_id = `inp_01935b4e-7c2a-7d10-8f3e-${String(world.inputs.length + 1).padStart(12, "0")}`;
          const images = item["images"] as string[] | undefined;
          world.inputs.push({ input_id, question_id: item["question_id"], answers: item["answers"], ...(images === undefined ? {} : { images: images.map((image_id) => ({ image_id, type: "image/png", bytes: 1 })) }), state: "pending", created_at: "2026-01-02T00:00:00.000Z" });
          return reply({ ok: true, item: { input_id } });
        }
        case "local_input_images.create":
          return reply({ ok: true, item: { images: (item["images"] as Row[]).map((_, i) => ({ image_id: `img_01935b4e-7c2a-7d10-8f3e-00000000000${i}`, url: "https://amzn-s3-demo-bucket.example.com/", fields: [{ name: "key", value: `k-${i}` }], expires_at: "2026-01-02T00:05:00.000Z" })) } });
        case "local_inputs.withdraw":
          world.inputs = world.inputs.map((input) => (input["input_id"] === item["input_id"] ? { ...input, state: "withdrawn" } : input));
          return reply({ ok: true, item: { input_id: item["input_id"] } });
        case "local_inputs.interrupt": {
          const input_id = `inp_01935b4e-7c2a-7d10-8f3e-${String(world.inputs.length + 1).padStart(12, "0")}`;
          world.inputs.push({ input_id, question_id: null, answers: [], interrupt: true, state: "pending", created_at: new Date().toISOString() });
          return reply({ ok: true, item: { input_id } });
        }
        default:
          throw new Error(`知らない操作: ${name}`);
      }
    },
  };
  return client as unknown as RouteClient<"R17">;
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

// 送る前の要約値の計算は、偽の時計の外で解ける
const settle = async () => {
  for (let i = 0; i < 5; i += 1) {
    await digested();
    await advance(0);
  }
};

async function open(world: World, online = true, device: ScreenDevice | null = null, self: string | null = null) {
  const view = render(<LocalSession client={online ? clientOf(world) : OFFLINE} io={io(online, device)} frame={FRAME} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" self={self} />);
  await advance(0);
  await advance(0);
  return view;
}

// つながっていないときの送信の口
const OFFLINE = { call: async () => ({ kind: "network", owner: SESSION }) } as unknown as RouteClient<"R17">;

// 端末のキャッシュの作り物。そろえ方の入口（begin・apply）で置いた写しを readSnapshot で返す
function deviceOf() {
  const stored = new Map<string, unknown>();
  const remembered: [string, unknown][] = [];
  let seq = 0;
  const device = {
    remember: async (kind: string, value: unknown) => void remembered.push([kind, value]),
    begin: async () => ({ fetchSeq: ++seq, generation: 0, owner: SESSION }),
    apply: async (_ticket: unknown, read: { snapshots: { kind: string; targetId: string; value: unknown }[] }) => {
      for (const s of read.snapshots) stored.set(`${s.kind}:${s.targetId}`, JSON.parse(JSON.stringify(s.value)));
      return "shown";
    },
    readSnapshot: async (kind: string, targetId: string) => {
      const value = stored.get(`${kind}:${targetId}`);
      return value === undefined ? { kind: "none" } : { kind: "value", value, receivedAt: Date.now(), generation: 0 };
    },
  } as unknown as ScreenDevice;
  return { device, stored, remembered };
}

// サブエージェントを count 個呼び出した会話。それぞれの会話に 1 行ずつ持つ
function worldWithAgents(count: number): World {
  const ids = Array.from({ length: count }, (_, i) => `agent000${i}`);
  const call = JSON.stringify({
    type: "assistant",
    uuid: "a-1",
    message: { id: "m-1", role: "assistant", content: ids.map((id, i) => ({ type: "tool_use", id: `toolu_${id}`, name: "Agent", input: { description: `調べる ${i}` } })) },
  });
  return worldOf({
    main: chunks([call], 1),
    agents: ids.map((id) => sessionRow({ agent_id: id, tool_use_id: `toolu_${id}` })),
    agent: Object.fromEntries(ids.map((id, i) => [id, chunks([human(100 + i)], 1, 0, `aaaaaaaaaaaaaaa${i}-0`)])),
  });
}

const threads = (host: HTMLElement) => [...host.querySelectorAll("button")].filter((b) => b.textContent?.includes("サブエージェントの会話"));
const agentCalls = (world: World, agent: string) => world.calls.filter((c) => c.name === "local_messages.list" && c.item["agent_id"] === agent);

const text = (host: HTMLElement) => host.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers();
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
  window.sessionStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("LocalSession", () => {
  it("枠の一覧を読む前でも、続きの会話は区切りから出し、引継ぎの文を発言として出さない", async () => {
    const { host } = await open(worldOf({ main: chunks([human(1)], 1), session: sessionRow({ continues: "organizer-0" }) }));
    expect(host.querySelectorAll('[data-kind="relay_switch"]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-kind="human"]')).toHaveLength(0);
  });

  it("会話に承認の行を出さず、帯の回答待ちは今答えられる依頼だけを数える。資料は会話から開くパネルで読み、質問は入力欄に下書きを入れるだけで送らない（#763・#1714）", async () => {
    const samples = approvalsGetDoc as unknown as { normal: { item: Row }[] };
    const [, , merge] = samples.normal.map((r) => r.item) as [Row, Row, Row];
    const at = (container_id: string) => ({ machine_id: MACHINE, container_id, repository: "acme/api" });
    const { ci: _ci, unverified: _unverified, ...old } = merge["material"] as Row;
    const own = { ...merge, title: "請求の一覧を絞り込む", place: at("dev-0"), pull_request: null, material: old, answerable: true };
    // 出し直された前の依頼など、人が今答えても進まない依頼（answerable が偽）と、ほかのコンテナの依頼
    const stale = { ...own, approval_id: "apr_stale", title: "出し直された前の依頼", answerable: false };
    const list = [own, stale, { ...own, approval_id: "apr_other", title: "ほかのコンテナ", place: at("dev-9") }];
    const world = worldOf({ main: chunks([human(1)], 1), session: sessionRow({ status: { workspace: { repository: "api" } } }) });
    const base = clientOf(world);
    const client = {
      call: async (name: string, items: readonly Row[]) =>
        name === "approvals.list" ? reply({ ok: true, items: list, next_cursor: null }) : name === "approvals.get" ? reply({ ok: true, item: own }) : (base.call as unknown as (n: string, i: readonly Row[]) => unknown)(name, items),
    } as unknown as RouteClient<"R17">;
    const frame = { ...FRAME, projectTeams: new Map([["prj_1", "team_1"]]) };
    const id = (own as Row)["approval_id"] as string;
    const { host } = render(<LocalSession client={client} io={io()} frame={frame} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" />, {}, `/?panel=approval&id=${id}`);
    for (let i = 0; i < 6; i++) await advance(0);
    expect(host.querySelectorAll("[data-approval]")).toHaveLength(0);
    expect(text(host)).not.toContain("出し直された前の依頼");
    const answer = host.querySelector('.nd-queue-band [data-group="answer"]');
    expect(answer?.textContent).toBe("回答待ち 1");
    expect(answer?.getAttribute("href")).toBe(`/approvals?item=${encodeURIComponent(`approval:${id}`)}`);
    // 資料の先頭は、固定の文の枠でなく、マージ先と先頭のコミットの 1 行（#1095）
    const panel = host.querySelector('[data-panel="approval"] [data-material]');
    expect(panel?.textContent).not.toContain("判断すること");
    expect(panel?.querySelector('[data-part="merge-line"]')?.textContent).toMatch(/^\S+ へ · [0-9a-f]{7}$/);
    click(buttonNamed(host, "質問する"));
    await advance(0);
    expect(host.querySelector<HTMLTextAreaElement>(".nd-composer textarea")?.value).toBe("「請求の一覧を絞り込む」の承認資料について質問です。");
    expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(false);
  });

  it("承認待ちの詳細から頼まれた下書きは、自分の会話宛てのものだけを受け取り、書きかけの後ろに足して、送らない", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const talk = "/m/mch_1/c/dev-0/sessions/organizer-1";
    let send!: (next: TalkRequest | null) => void;
    let left: TalkRequest | null = null;
    function Framed() {
      const request = useState<TalkRequest | null>(null);
      [left, send] = request;
      return (
        <TalkRequestContext value={request}>
          <LocalSession client={clientOf(world)} io={io()} frame={FRAME} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" />
        </TalkRequestContext>
      );
    }
    const { host } = render(<Framed />, {}, talk);
    for (let i = 0; i < 6; i++) await advance(0);
    const field = () => host.querySelector<HTMLTextAreaElement>(".nd-composer textarea")?.value;
    const other = { path: "/m/mch_1/c/dev-9/sessions/organizer-9", draft: "ほかの会話への質問" };
    act(() => send(other));
    await advance(0);
    expect([field(), left]).toEqual(["", other]);
    for (const draft of ["1 つ目の質問", "2 つ目の質問"]) {
      act(() => send({ path: talk, draft }));
      await advance(0);
    }
    expect(field()).toMatch(/^1 つ目の質問\s+2 つ目の質問$/);
    expect(left).toBeNull();
    expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(false);
  });

  it("既定では内部の行と思考を出さず、見出しの「⋯」の切り替えで出す。切り替えは端末に覚える（#1010・#1197）", async () => {
    const record = (n: number, type: string) => JSON.stringify({ type, uuid: `r-${n}` });
    const part = (n: number, block: object) => JSON.stringify({ type: "assistant", uuid: `a-${n}`, message: { id: `m-${n}`, model: "m", content: [block] } });
    const lines = [human(1), record(1, "mode"), record(2, "data-flow-records"), part(1, { type: "thinking", thinking: "考えの本文" }), part(2, { type: "thinking", thinking: "" }), part(3, { type: "text", text: "応答の本文" })];
    const { host } = await open(worldOf({ main: chunks(lines, 1) }));
    expect(host.querySelectorAll('[data-kind="internal"]')).toHaveLength(0);
    expect(buttonNamed(host, "思考")).toBeUndefined();
    expect(text(host)).toContain("応答の本文");
    click(buttonNamed(host, "⋯"));
    const toggle = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((input) => input.parentElement?.textContent?.includes("内部の行と思考を表示"));
    click(toggle);
    await advance(0);
    expect(host.querySelectorAll('[data-kind="internal"]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-kind="assistant"]')).toHaveLength(2);
    click(buttonNamed(host, "内部の行"));
    expect(text(host)).toContain("data-flow-records");
    expect(window.localStorage.getItem("nd-transcript-detail")).toBe("true");
    unmountAll();
    const again = await open(worldOf({ main: chunks(lines, 1) }));
    expect(again.host.querySelectorAll('[data-kind="internal"]')).toHaveLength(1);
  });

  it("末尾のページから開き、見出しに置き場が出る", async () => {
    const world = worldOf({ main: chunks(Array.from({ length: 120 }, (_, i) => human(i)), 1000) });
    const { host } = await open(world);
    expect(text(host)).toContain("acme-organizer");
    expect(text(host)).toContain("acme-pc › dev-0");
    expect(text(host)).toContain("発言 119");
    expect(text(host)).not.toContain("発言 0");
    const firstRead = world.calls.find((c) => c.name === "local_messages.list");
    expect(firstRead?.item).toMatchObject({ direction: "older", machine_id: MACHINE, container_id: "dev-0", session_id: "organizer-1" });
    expect(firstRead?.item["cursor"]).toBeUndefined();
  });

  it("見出しに名前・状態・ブランチを出し、モデルと使用率は入力欄のすぐ下だけに出す。ブランチが届いていなければ会話ログから取る", async () => {
    const line = JSON.stringify({ ...JSON.parse(human(1)), gitBranch: "feature/log" });
    const status = { schema: 1, updated_at: new Date().toISOString(), model: { display_name: "Opus 5.5" }, context: { used_tokens: 252000, used_percentage: 63 } };
    const session = sessionRow({ status, state: { kind: "working", at: new Date().toISOString() } });
    const world = worldOf({ main: chunks([line], 1), session });
    const { host } = await open(world);
    const head = host.querySelector<HTMLElement>(".nd-local-head")!;
    expect(head.querySelector("h1")?.textContent).toBe("acme-organizer");
    for (const shown of ["実行中", "acme-pc › dev-0 ・ feature/log"]) expect(text(head)).toContain(shown);
    const bars = host.querySelectorAll(".nd-status");
    expect(bars).toHaveLength(1);
    expect(bars[0]?.previousElementSibling?.className).toBe("nd-composer-box");
    expect(text(bars[0] as HTMLElement)).toContain("コンテキスト 252k");
    world.session = { ...session, status: { ...status, workspace: { repository: "web", branch: "run/7" } } };
    await advance(2000);
    expect(text(head)).toContain("web・run/7");
    expect(text(head)).not.toContain("feature/log");
  });

  it("見出しの右には「⋯」と「進捗」のボタンだけを置き、「名前」「過去の会話」のメニューを置かない。「⋯」に表示とターミナルへの接続が入る（#1197）", async () => {
    const { host } = await open(worldOf({ main: chunks([human(1)], 1) }));
    const actions = host.querySelector<HTMLElement>(".nd-local-actions")!;
    expect([...actions.querySelectorAll(":scope > * > button, :scope > button")].map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["acme-organizer の操作", "進捗"]);
    expect(buttonNamed(host, "過去の会話")).toBeUndefined();
    expect(buttonNamed(host, "名前")).toBeUndefined();
    click(buttonNamed(host, "⋯"));
    const menu = text(actions.querySelector(".nd-menu-panel")!);
    expect(menu).toContain("内部の行と思考を表示");
    expect(buttonNamed(actions, "ターミナルに接続")).toBeDefined();
    // コマンドと説明は、メニューの中に広げない（#1496）
    expect(menu).not.toContain("claude --resume");
    // フロントから始めていないセッションは名前を変えられないので、見出しの名前は押せる所にならない
    expect(host.querySelector("h1")?.textContent).toBe("acme-organizer");
    expect(host.querySelector("h1 button")).toBeNull();
  });

  it("「⋯」の「ターミナルに接続」は、フロントが作ったものでないコンテナの会話では、会話を続けるコマンドだけをダイアログに出す", async () => {
    const { host } = await open(worldOf({ main: chunks([human(1)], 1) }));
    click(buttonNamed(host, "⋯"));
    click(buttonNamed(host, "ターミナルに接続"));
    const dialog = host.querySelector("dialog")!;
    expect(text(dialog)).toContain("claude --resume organizer-1");
    expect(dialog.querySelector('[data-part="run-on-machine"]')?.textContent).toContain("acme-pc");
    // フロントが作ったものでないコンテナの会話には、シェルを開くコマンドも見出しも出さない（#1518）
    expect(dialog.querySelectorAll("pre")).toHaveLength(1);
    expect(dialog.querySelector("h3")).toBeNull();
    expect(dialog.querySelector('[data-part="terminal-shell"]')).toBeNull();
    expect(buttonNamed(dialog, "コピー")?.getAttribute("aria-label")).toBe("コマンドをコピー");
    click(buttonNamed(dialog, "閉じる"));
    expect(host.querySelector("dialog")).toBeNull();
  });

  it("開いている間に足したチャンクが、再読み込みなしで 2 秒ごとに末尾へ出る", async () => {
    const world = worldOf({ main: chunks([human(1), human(2)], 10) });
    const { host } = await open(world);
    expect(text(host)).toContain("発言 2");
    world.main.push(...chunks([human(3)], 12, world.main.at(-1)!.offset + world.main.at(-1)!.length));
    await advance(2000);
    expect(text(host)).toContain("発言 3");
    const newer = world.calls.filter((c) => c.name === "local_messages.list").at(-1);
    expect(newer?.item).toMatchObject({ direction: "newer", cursor: "11" });
  });

  it("50 チャンクを超える分が、続けて出る", async () => {
    const world = worldOf({ main: chunks([human(0)], 1) });
    const { host } = await open(world);
    const start = world.main[0]!.offset + world.main[0]!.length;
    world.main.push(...chunks(Array.from({ length: 130 }, (_, i) => human(i + 1)), 2, start));
    await advance(2000);
    expect(text(host)).toContain("発言 130");
  });

  it("複数のチャンクに分かれた 1 行は、1 行で出る", async () => {
    const line = human(7);
    const bytes = encoder.encode(`${line}\n`);
    const cut = [bytes.slice(0, 20), bytes.slice(20, 60), bytes.slice(60)];
    let offset = 0;
    const parts: Chunk[] = cut.map((part, i) => {
      const chunk: Chunk = { seq: 5 + i, file_id: "0123456789abcdef-0", offset, length: part.length, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: Buffer.from(part).toString("base64") };
      offset += part.length;
      return chunk;
    });
    const { host } = await open(worldOf({ main: parts }));
    expect(text(host)).toContain("発言 7");
    expect(host.querySelectorAll("article").length).toBe(1);
  });

  it("欠落範囲のマーカーが、理由ごとの文で出る", async () => {
    const lines = chunks([human(1)], 1);
    const gap = (seq: number, reason: string): Chunk => ({ seq, file_id: "0123456789abcdef-0", offset: lines[0]!.length, length: 100, read_at: "2026-01-02T00:00:00.000Z", gap: true, gap_reason: reason, body: null });
    const missing = await open(worldOf({ main: [...lines, gap(2, "missing")] }));
    expect(text(missing.host)).toContain("この間の会話は PC に残っていません");
    unmountAll();
    const paused = await open(worldOf({ main: [...lines, gap(2, "paused")] }));
    expect(text(paused.host)).toContain("この間は送るのを止めていました");
  });

  it("会話ログの ID が変わると、区切りの 1 行が出る", async () => {
    const first = chunks([human(1)], 1, 0, "0123456789abcdef-0");
    const second = chunks([human(2)], 2, 0, "fedcba9876543210-0");
    const { host } = await open(worldOf({ main: [...first, ...second] }));
    expect(text(host)).toContain("会話ログのファイルが切り替わりました");
  });

  it("conductor の会話では「Issue の実行の会話は閲覧のみできます」が出る", async () => {
    const { host } = await open(worldOf({ main: chunks([human(1)], 1), session: sessionRow({ role: "conductor" }) }));
    expect(text(host)).toContain("Issue の実行の会話は閲覧のみできます");
  });

  it.each(["organizer", "conductor", "butler"])("role が %s の会話は、AI の発言に役の名前の行も絵も付けず、発言の文だけを出す（#3337）", async (role) => {
    const requested = JSON.stringify({
      type: "attachment",
      uuid: "u-9",
      attachment: { type: "hook_additional_context", hookEvent: "PostToolBatch", content: [`${inputMark(null, "ask_conversation")}\n見本の知らせ`] },
    });
    const said = (n: number) => JSON.stringify({ type: "assistant", uuid: `a-${n}`, message: { id: `m-${n}`, role: "assistant", content: [{ type: "text", text: `応答 ${n}` }] } });
    const { host } = await open(worldOf({ main: chunks([human(1), said(1), said(2), requested, said(3)], 1), session: sessionRow({ role }) }));
    const rows = [...host.querySelectorAll(".nd-chat-flow > li")];
    expect(rows.map((row) => row.querySelector(".nd-unit")!.getAttribute("data-kind"))).toEqual(["human", "assistant", "assistant", "human", "assistant"]);
    expect(rows[3]!.textContent).toContain("nd-factory からの依頼");
    for (const [at, i] of [1, 2, 4].entries()) {
      const article = rows[i]!.querySelector("article")!;
      expect([...article.children].map((el) => el.classList.contains("nd-unit"))).toEqual([true]);
      expect(article.querySelector(".nd-unit-body")!.textContent).toBe(`応答 ${at + 1}`);
      expect(article.textContent).not.toMatch(/オーガナイザー|ワーカー|バトラー/);
    }
  });

  it("organizer の会話では「読むだけです」を出さない", async () => {
    const { host } = await open(worldOf({ main: chunks([human(1)], 1) }));
    expect(text(host)).not.toContain("読むだけです");
  });

  it("PC の知らせを会話の本文に出さず、見ている PC と、入力欄の上の 1 行がオフラインを言うかを枠へ伝える（#2224）", async () => {
    const watchedBy = async (session: Row) => {
      const watch = vi.fn();
      const client = clientOf(worldOf({ main: chunks([human(1)], 1), session: sessionRow(session), machine: machineRow({ state: "offline", collector_state: "docker_unavailable" }) }));
      const { host } = render(
        <WatchMachineContext value={watch}>
          <LocalSession client={client} io={io()} frame={FRAME} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" />
        </WatchMachineContext>,
      );
      for (let i = 0; i < 6; i++) await advance(0);
      expect(host.querySelector("[data-notice]")).toBeNull();
      expect(text(host)).not.toContain("PC に接続できません");
      unmountAll();
      return watch.mock.lastCall;
    };
    // 状態を送らない版の会話には、上の 1 行が出ない
    expect(await watchedBy({})).toEqual([MACHINE, false]);
    expect(await watchedBy({ state: { kind: "working", at: "2026-01-02T00:00:00.000Z" } })).toEqual([MACHINE, true]);
  });

  it("登録を解除した後（404）は見つからない表示になり、読み出しを止める", async () => {
    const world = worldOf({ status: 404 });
    const { host } = await open(world);
    expect(host.querySelector('[data-state="notFound"]')).not.toBeNull();
    const before = world.calls.length;
    await advance(6000);
    expect(world.calls.length).toBe(before);
  });

  it("コンテナの ID の形でない URL（PC のシェルの会話の host）は、端末に残した会話も出さずに見つからない表示にし、端末の写しを消す", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const { device, stored } = deviceOf();
    const target = `${MACHINE}/host/organizer-1`;
    stored.set(`local-sessions:${target}`, { machine: machineRow(), session: sessionRow(), agents: [] });
    stored.set(`local-messages:${target}`, { items: chunks([human(1)], 1), older: false });
    const { host } = render(<LocalSession client={clientOf(world)} io={io(true, device)} frame={FRAME} machineId={MACHINE} containerId="host" sessionId="organizer-1" />);
    await advance(3000);
    expect(host.querySelector('[data-state="notFound"]')).not.toBeNull();
    expect(world.calls).toEqual([]);
    expect(text(host)).not.toContain("発言 1");
    expect(stored.get(`local-messages:${target}`)).toEqual({ items: [], older: false });
  });

  it("セッションの行が一覧に無ければ見つからない表示", async () => {
    const { host } = await open(worldOf({ session: null }));
    expect(host.querySelector('[data-state="notFound"]')).not.toBeNull();
  });

  it("つながらなくなっても、それまでに出した単位を残し、つながりが戻ると続きを足す", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const flaky = clientOf(world);
    let down = false;
    const client = { call: async (...args: Parameters<typeof flaky.call>) => (down ? { kind: "network", owner: SESSION } : flaky.call(...args)) } as unknown as RouteClient<"R17">;
    const { host } = render(<LocalSession client={client} io={io()} frame={FRAME} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" />);
    await advance(0);
    await advance(0);
    expect(text(host)).toContain("発言 1");
    down = true;
    await advance(4000);
    expect(text(host)).toContain("発言 1");
    down = false;
    const tail = world.main.at(-1)!;
    world.main.push(...chunks([human(2)], 2, tail.offset + tail.length));
    await advance(2000);
    expect(text(host)).toContain("発言 2");
  });

  it("返事の来ない読み出しがあっても、期限を過ぎて見える状態へ戻ると読み直し、失敗の表示が消える。後から届いた古い応答で上書きしない（#3469）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const { host } = await open(world);
    const lastRead = () => text(host).includes("最終読み込み");
    const answers: ((item: unknown) => void)[] = [];
    const old = { ok: true, items: [sessionRow({ name: "old-name" })], next_cursor: null };
    world.replies = { "local_sessions.list": () => new Promise((resolve) => void answers.push(resolve)) };
    await advance(2000);
    vi.setSystemTime(Date.now() + RESPONSE_TIMEOUT_MS);
    expect(answers).toHaveLength(1);

    const tail = world.main.at(-1)!;
    world.main.push(...chunks([human(2)], 2, tail.offset + tail.length));
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await advance(0);
    expect(answers).toHaveLength(2);
    expect(lastRead()).toBe(true);
    world.replies = {};
    await act(async () => answers[1]!({ ok: true, items: [sessionRow({ name: "new-name" })], next_cursor: null }));
    await advance(0);
    expect(text(host)).toContain("発言 2");
    expect(lastRead()).toBe(false);
    await act(async () => answers[0]!(old));
    await advance(0);
    expect(text(host)).not.toContain("old-name");
    expect(host.querySelectorAll('[data-kind="human"]')).toHaveLength(2);
  });

  it("会話を読む途中で返事が止まっていても、見える状態へ戻ると、その終わりを待たずに続きを読む（#3469）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const { host } = await open(world);
    const answers: ((item: unknown) => void)[] = [];
    world.replies = { "local_messages.list": () => new Promise((resolve) => void answers.push(resolve)) };
    await advance(2000);
    vi.setSystemTime(Date.now() + RESPONSE_TIMEOUT_MS);
    expect(answers).toHaveLength(1);
    world.replies = {};
    const tail = world.main.at(-1)!;
    const next = chunks([human(2)], 2, tail.offset + tail.length);
    world.main.push(...next);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await advance(0);
    expect(text(host)).toContain("発言 2");
    await act(async () => answers[0]!({ ok: true, items: next, next_cursor: null }));
    await advance(0);
    expect(host.querySelectorAll('[data-kind="human"]')).toHaveLength(2);
  });

  it.each(["begin", "readSnapshot"] as const)("端末のキャッシュ（%s）が返らなくても、決めた時間で見切って会話を読み、その後も間隔ごとに読む（#3736）", async (stuck) => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const device = { ...deviceOf().device, [stuck]: () => new Promise(() => {}) } as unknown as ScreenDevice;
    const { host } = await open(world, true, device);
    expect(text(host)).not.toContain("発言 1");
    // 開いたときの写しの読み出しは 2 回続くことがある
    await advance(CACHE_WAIT_MS * 2);
    expect(text(host)).toContain("発言 1");

    // 返らないままの準備を、読み直しのたびに待ち直さない
    const tail = world.main.at(-1)!;
    world.main.push(...chunks([human(2)], 2, tail.offset + tail.length));
    await advance(2000);
    expect(text(host)).toContain("発言 2");
  });

  it("見切った写しの読み出しが後から届いても、サーバーから読んだ会話を上書きしない（#3736）", async () => {
    const world = worldOf({ main: chunks([human(1), human(2)], 1) });
    const { device, stored } = deviceOf();
    const arrivals: (() => void)[] = [];
    const late = async (kind: string) => {
      await new Promise<void>((resolve) => void arrivals.push(resolve));
      const value = kind === "local-sessions" ? { machine: machineRow(), session: sessionRow({ name: "old-name" }), agents: [] } : { items: chunks([human(9)], 1), older: false };
      return { kind: "value", value, receivedAt: Date.now(), generation: 0 };
    };
    const { host } = await open(world, true, { ...device, readSnapshot: late } as unknown as ScreenDevice);
    await advance(CACHE_WAIT_MS * 2);
    expect(text(host)).toContain("発言 2");
    while (arrivals.length > 0) {
      arrivals.shift()!();
      await advance(0);
    }
    await advance(20_000);
    expect(text(host)).not.toContain("old-name");
    expect(text(host)).not.toContain("発言 9");
    expect(JSON.stringify(stored.get(`local-messages:${MACHINE}/dev-0/organizer-1`))).toBe(JSON.stringify({ items: world.main, older: false }));
  });

  it("会話の行が空のとき「まだ発言がありません」", async () => {
    const { host } = await open(worldOf());
    expect(text(host)).toContain("まだ発言がありません");
  });

  it("開いたときは、最新の 20 チャンクだけを読む", async () => {
    const world = worldOf({ main: chunks(Array.from({ length: 80 }, (_, i) => human(i)), 100) });
    const { host } = await open(world);
    const firstRead = world.calls.find((c) => c.name === "local_messages.list");
    expect(firstRead?.item).toMatchObject({ direction: "older", limit: 20 });
    // 読んだ最初のチャンクの行は、前のチャンクが無いと行の始まりと分からないので出ない
    expect(text(host)).toContain("発言 61");
    expect(text(host)).not.toContain("発言 59");
  });

  it("末尾の 1 ページから出て、「古い分を読む」で、その前の 20 チャンクが前に足される", async () => {
    const world = worldOf({ main: chunks(Array.from({ length: 80 }, (_, i) => human(i)), 100) });
    const { host } = await open(world);
    expect(text(host)).not.toContain("発言 59");
    click(buttonNamed(host, "以前のメッセージを読み込む"));
    await advance(0);
    await advance(0);
    expect(text(host)).toContain("発言 41");
    expect(text(host)).not.toContain("発言 39");
    const older = world.calls.filter((c) => c.name === "local_messages.list").at(-1);
    expect(older?.item).toMatchObject({ direction: "older", cursor: "160", limit: 20 });
  });

  it("流れの上端が見えている高さの 2 倍より近づくと、押さなくても古い分を読み足す。離れている間は読まない", async () => {
    const world = worldOf({ main: chunks(Array.from({ length: 80 }, (_, i) => human(i)), 100) });
    const { host } = await open(world);
    await advance(400);
    const flow = host.querySelector("ol")!;
    const olderReads = () => world.calls.filter((c) => c.name === "local_messages.list" && c.item["direction"] === "older").length;
    const reads = olderReads();
    // 上端が画面の 3 つ分より上にある（jsdom は寸法を持たないので、位置を作り物にする）
    const rect = vi.spyOn(flow, "getBoundingClientRect").mockReturnValue({ top: -window.innerHeight * 3, bottom: window.innerHeight, height: window.innerHeight * 4 } as DOMRect);
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
    });
    await advance(0);
    expect(olderReads()).toBe(reads);
    // 上へ送り、上端が画面の 1 つ分の上まで近づいた
    rect.mockReturnValue({ top: -window.innerHeight, bottom: window.innerHeight * 3, height: window.innerHeight * 4 } as DOMRect);
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
    });
    await advance(0);
    await advance(0);
    expect(text(host)).toContain("発言 41");
    const older = world.calls.filter((c) => c.name === "local_messages.list").find((c) => c.item["cursor"] === "160");
    expect(older?.item).toMatchObject({ direction: "older", limit: 20 });
  });

  it("読み足せなかったときは、上端の近くで送り続けても頼み直さない", async () => {
    const world = worldOf({ main: chunks(Array.from({ length: 80 }, (_, i) => human(i)), 100) });
    const { host } = await open(world);
    await advance(400);
    world.olderFails = true;
    const flow = host.querySelector("ol")!;
    vi.spyOn(flow, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: window.innerHeight, height: window.innerHeight } as DOMRect);
    const olderReads = () => world.calls.filter((c) => c.name === "local_messages.list" && c.item["cursor"] !== undefined).length;
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        window.dispatchEvent(new Event("scroll"));
      });
      await advance(0);
    }
    expect(text(host)).toContain("以前のメッセージを読み込めませんでした");
    expect(olderReads()).toBe(1);
  });

  it("末尾に付いていないときは送らず、「新しい発言 N 件」が出て、押すと消える", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const { host } = await open(world);
    const flow = host.querySelector("ol");
    expect(flow).not.toBeNull();
    // 開いた直後は数フレームのあいだ末尾に付け直すので、終わるのを待つ
    await advance(400);
    // 末尾から 48 px を超えて離れたことにする（jsdom は寸法を持たないので、位置を作り物にする）
    const rect = vi.spyOn(flow!, "getBoundingClientRect").mockReturnValue({ bottom: window.innerHeight + 500 } as DOMRect);
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
    });
    const tail = world.main.at(-1)!;
    world.main.push(...chunks([human(2), human(3)], 2, tail.offset + tail.length));
    await advance(2000);
    expect(text(host)).toContain("新しい発言 2 件");
    rect.mockReturnValue({ bottom: window.innerHeight } as DOMRect);
    click(buttonNamed(host, "新しい発言 2 件"));
    await advance(0);
    expect(text(host)).not.toContain("新しい発言");
  });

  it("Agent の呼び出しのカードを開くと、agent_id つきで読み、サブエージェントの会話が出る。結ぶ行が無ければ届いていないと出る", async () => {
    const call = JSON.stringify({
      type: "assistant",
      uuid: "a-1",
      timestamp: "2026-01-02T00:00:00.000Z",
      message: { id: "m-1", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_01", name: "Agent", input: { description: "調べる" } }] },
    });
    const sub = JSON.stringify({ type: "user", uuid: "s-1", isSidechain: false, message: { role: "user", content: "調べもの" } });
    const world = worldOf({
      main: chunks([call], 1),
      agents: [sessionRow({ agent_id: "a1b2c3d4e5f6a7b8c", parent_file_id: "0123456789abcdef-0", tool_use_id: "toolu_01", name: "acme-sub" })],
      agent: { a1b2c3d4e5f6a7b8c: chunks([sub], 1, 0, "aaaaaaaaaaaaaaaa-0") },
    });
    const { host } = await open(world);
    click(buttonNamed(host, "サブエージェント: 調べる"));
    await advance(0);
    click(buttonNamed(host, "サブエージェントの会話"));
    await advance(0);
    await advance(0);
    expect(world.calls.some((c) => c.name === "local_messages.list" && c.item["agent_id"] === "a1b2c3d4e5f6a7b8c")).toBe(true);
    expect(text(host)).toContain("調べもの");
    // 閉じると読み出しを止める
    click(buttonNamed(host, "サブエージェントの会話"));
    await advance(0);
    const count = world.calls.filter((c) => c.item["agent_id"] !== undefined).length;
    await advance(6000);
    expect(world.calls.filter((c) => c.item["agent_id"] !== undefined).length).toBe(count);
  });

  it("読んだ会話の残りの数を、一覧に無いサブエージェントのカードと命令の候補に出す（#4025）", async () => {
    const world = worldWithAgents(1);
    world.agents = [];
    world.session = sessionRow({ subagents_remaining: 3, skills_remaining: 5, commands: { skills: [{ name: "ndf:release", description: "Release." }], builtins: [] } });
    const { host } = await open(world);
    click(buttonNamed(host, "サブエージェント: 調べる 0"));
    await advance(0);
    click(threads(host)[0]!);
    await advance(0);
    expect([...host.querySelectorAll('[data-part="remaining"]')].map((e) => e.textContent?.slice(0, 11))).toEqual(["ほかに 3 件あります"]);
    typeInto(host.querySelector("textarea")!, "/");
    expect(host.querySelector('[data-part="command-menu"] [data-part="remaining"]')?.textContent).toContain("ほかに 5 件あります");
  });

  it("開いたサブエージェントの会話は、一覧を読み直しても購読を作り直さず、続きだけを読む", async () => {
    const world = worldWithAgents(1);
    const { host } = await open(world);
    click(buttonNamed(host, "サブエージェント: 調べる 0"));
    await advance(0);
    click(threads(host)[0]!);
    await advance(0);
    await advance(6000);
    expect(text(host)).toContain("発言 100");
    const calls = agentCalls(world, "agent0000");
    expect(calls.filter((c) => c.item["direction"] === "older")).toHaveLength(1);
    expect(calls.filter((c) => c.item["direction"] === "newer").length).toBeGreaterThan(0);
  });

  it("サブエージェントの会話の中の画像は、押すまで読まず、押すとその会話の行から開く", async () => {
    const blobs: Blob[] = [];
    URL.createObjectURL = (blob) => `blob:${blobs.push(blob as Blob)}`;
    URL.revokeObjectURL = () => {};
    const picture = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: btoa(data) } });
    const world = worldWithAgents(1);
    // 本体の同じ番号の行にも別の画像を置き、取り違えないことを見る
    const main = JSON.stringify({ type: "user", uuid: "u-1", message: { role: "user", content: [picture("main")] } });
    const call = new TextDecoder().decode(Buffer.from(world.main[0]!.body!, "base64")).trimEnd();
    world.main = chunks([main, call], 1);
    world.agent["agent0000"] = chunks([JSON.stringify({ type: "user", uuid: "s-1", message: { role: "user", content: [picture("sub")] } })], 1, 0, "aaaaaaaaaaaaaaa0-0");
    const { host } = await open(world);
    click(buttonNamed(host, "サブエージェント: 調べる 0"));
    await advance(0);
    click(threads(host)[0]!);
    await advance(0);
    await advance(0);
    const thread = threads(host)[0]!.closest(".nd-disclosure") as HTMLElement;
    expect(thread.querySelector("img")).toBeNull();
    click(buttonNamed(thread, "画像を表示"));
    await advance(0);
    expect(thread.querySelector("img")?.getAttribute("src")).toBe("blob:1");
    expect(blobs.map((blob) => blob.size)).toEqual(["sub".length]);
  });

  it("4 つ目のサブエージェントの会話を開くと、最初のカードが畳まれ、その読み出しも止まる", async () => {
    const world = worldWithAgents(4);
    const { host } = await open(world);
    for (let i = 0; i < 4; i += 1) {
      click(buttonNamed(host, `サブエージェント: 調べる ${i}`));
      await advance(0);
    }
    for (let i = 0; i < 4; i += 1) {
      click(threads(host)[i]!);
      await advance(0);
    }
    await advance(0);
    expect(threads(host).map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "true", "true", "true"]);
    const before = agentCalls(world, "agent0000").length;
    const others = agentCalls(world, "agent0001").length;
    await advance(6000);
    expect(agentCalls(world, "agent0000")).toHaveLength(before);
    expect(agentCalls(world, "agent0001").length).toBeGreaterThan(others);
    for (const n of [101, 102, 103]) expect(text(host)).toContain(`発言 ${n}`);
  });

  it("読んだ会話は、閉じてからつながらない状態で開いても端末のキャッシュから出る。つながって開くと、その続きから読む", async () => {
    const { device, remembered } = deviceOf();
    const world = worldOf({ main: chunks([human(1), human(2)], 10) });
    await open(world, true, device);
    await advance(0);
    // 次に最初のページ（R2）を開いたときに出す会話
    expect(remembered).toEqual([["last-conversation", { machine_id: MACHINE, container_id: "dev-0", session_id: "organizer-1" }]]);
    unmountAll();
    await advance(0);

    const offline = await open(world, false, device);
    await advance(0);
    expect(text(offline.host)).toContain("acme-organizer");
    expect(text(offline.host)).toContain("発言 2");
    expect(text(offline.host)).toContain("最終読み込み");
    expect(text(offline.host)).toContain("これより前は、オンラインになると表示できます");
    unmountAll();

    const tail = world.main.at(-1)!;
    world.main.push(...chunks([human(3)], 12, tail.offset + tail.length));
    world.calls.length = 0;
    const online = await open(world, true, device);
    await advance(0);
    expect(text(online.host)).toContain("発言 1");
    expect(text(online.host)).toContain("発言 3");
    expect(world.calls.find((c) => c.name === "local_messages.list")?.item).toMatchObject({ direction: "newer", cursor: "11" });
  });

  it("登録を解除した会話は、端末のキャッシュからも消え、つながらない状態で開いても出ない", async () => {
    const { device, stored } = deviceOf();
    const world = worldOf({ main: chunks([human(1)], 1) });
    await open(world, true, device);
    await advance(0);
    unmountAll();
    await advance(0);
    world.status = 404;
    await open(world, true, device);
    await advance(0);
    unmountAll();
    expect(JSON.stringify([...stored.values()])).not.toContain("body");
    const { host } = await open(world, false, device);
    await advance(0);
    expect(host.querySelector('[data-state="offlineNotCached"]')).not.toBeNull();
  });

  it("上限で落とした後も、境目のチャンクの中の行を欠かずに古い方へ読み足す", async () => {
    // 1 チャンクに大きな行を 4 つ入れ、行の上限（24 MB）を超えさせる
    const pad = "x".repeat(1024 * 1024);
    const big = (n: number) => JSON.stringify({ type: "user", uuid: `u-${n}`, message: { role: "user", content: [{ type: "text", text: `発言 ${n}。` }, { type: "image", source: { type: "base64", media_type: "image/png", data: pad } }] } });
    const world = worldOf({ main: chunks([0, 4, 8, 12, 16].map((n) => [n, n + 1, n + 2, n + 3].map(big).join("\n")), 10) });
    const { host } = await open(world);
    await advance(0);
    const last = world.main.at(-1)!;
    world.main.push(...chunks([[20, 21, 22, 23, 24, 25].map(big).join("\n")], 15, last.offset + last.length));
    await advance(2000);
    expect(text(host)).toContain("発言 25。");
    expect(text(host)).not.toContain("発言 1。");
    click(buttonNamed(host, "以前のメッセージを読み込む"));
    await advance(0);
    await advance(0);
    for (let n = 0; n < 4; n += 1) expect(text(host)).toContain(`発言 ${n}。`);
  });

  it("結ぶ行の無い Agent の呼び出しに「サブエージェントの会話は手元に見つかりません」を添える", async () => {
    const call = JSON.stringify({
      type: "assistant",
      uuid: "a-1",
      message: { id: "m-1", role: "assistant", content: [{ type: "tool_use", id: "toolu_02", name: "Agent", input: { description: "調べる" } }] },
    });
    const { host } = await open(worldOf({ main: chunks([call], 1) }));
    click(buttonNamed(host, "サブエージェント: 調べる"));
    await advance(0);
    click(buttonNamed(host, "サブエージェントの会話"));
    await advance(0);
    expect(text(host)).toContain("サブエージェントの会話は PC に見つかりません");
  });
});

// useTranscript（Worker が無い環境・Worker が落ちたとき）
type Probe = { current: UseTranscript | null };

function Harness({ probe, sessionKey, createWorker }: { probe: Probe; sessionKey: string; createWorker?: () => WorkerLike | null }) {
  const transcript = useTranscript(sessionKey, createWorker === undefined ? {} : { createWorker });
  useEffect(() => {
    probe.current = transcript;
  });
  return <p data-units={transcript.units.length} data-epoch={transcript.epoch} data-failed={String(transcript.failed)} />;
}

const body = (line: string, seq: number, offset = 0) => ({ seq, fileId: "f-0", generation: 0, startOffset: offset, length: encoder.encode(`${line}\n`).length, body: encoder.encode(`${line}\n`), gapReason: null });

// 現状固定。会話の読み出し（useLocalSession）を分ける前の動きを、分かれ道ごとに固定する（#3149）
describe("会話の読み出しの分かれ道", () => {
  const reads = (world: World) => world.calls.filter((c) => c.name === "local_messages.list").map((c) => c.item);
  const failing = (status: number) => ({ "local_messages.list": () => ({ ok: false, status }) });
  const push = (world: World, ...lines: string[]) => {
    const tail = world.main.at(-1)!;
    world.main.push(...chunks(lines, tail.seq + 1, tail.offset + tail.length));
  };

  /** つながる会話の ID の並び（古い順）を枠の一覧から受ける、会話のページ */
  const linkedTo = (world: World) => {
    const client = clientOf(world);
    const held = io();
    return (ids: readonly string[]) => {
      const rows = ids.map((session_id, i) => sessionRow({ session_id, continues: ids[i - 1] ?? null }));
      return (
        <SessionFeedContext value={{ ...NO_FEED, kind: "ready", rows: [{ row: rows.at(-1), earlier: rows.slice(0, -1), expired: false }] } as never}>
          <LocalSession client={client} io={held} frame={FRAME} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" />
        </SessionFeedContext>
      );
    };
  };

  it.each([
    [404, true],
    [500, false],
  ])("最新のページが %d なら、見つからない表示にするのは 404 だけで、500 は読み直して出す", async (status, gone) => {
    const world = worldOf({ main: chunks([human(1)], 1), replies: failing(status) });
    const { host } = await open(world);
    expect(host.querySelector('[data-state="notFound"]') !== null).toBe(gone);
    world.replies = {};
    await advance(2000);
    expect(text(host).includes("発言 1")).toBe(!gone);
  });

  it.each([
    [404, true],
    [500, false],
  ])("続きの読み出しが %d なら、見つからない表示にするのは 404 だけで、500 は出した分を残して読み直す", async (status, gone) => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const { host } = await open(world);
    push(world, human(2));
    world.replies = failing(status);
    await advance(2000);
    expect([host.querySelector('[data-state="notFound"]') !== null, text(host).includes("発言 1")]).toEqual([gone, !gone]);
    world.replies = {};
    await advance(2000);
    expect(text(host).includes("発言 2")).toBe(!gone);
  });

  it("バイト列が続かないチャンクが届いたら、次の読み出しで最新のページから読み直す", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    await open(world);
    const tail = world.main.at(-1)!;
    world.main.push(...chunks([human(3)], 3, tail.offset + tail.length + 10));
    world.calls.length = 0;
    await advance(4000);
    expect(reads(world)).toMatchObject([{ direction: "newer", cursor: "1" }, { direction: "older", limit: 20 }]);
  });

  // 1 行が 1 MB の会話。30 行なら、古い分を 1 回読み足すと、上限（24 MB）で新しい側が落ちる
  const LATEST = "この先は読み込んでいません。最新へ戻る";
  const big = (n: number) => JSON.stringify({ type: "user", uuid: `u-${n}`, message: { role: "user", content: [{ type: "text", text: `発言 ${n}。` }, { type: "image", source: { type: "base64", media_type: "image/png", data: "x".repeat(1024 * 1024) } }] } });
  const longWorld = (rows = 30) => worldOf({ main: chunks(Array.from({ length: rows }, (_, i) => big(i)), 100) });
  const older = async (host: HTMLElement) => {
    click(buttonNamed(host, "以前のメッセージを読み込む"));
    await advance(0);
    await advance(0);
  };
  // 流れの下端を、下に固定した領域の上端から distance だけ下に置いて送る（jsdom は寸法を持たず、固定した領域の上端は 0 になる）
  const scrollFlow = async (host: HTMLElement, distance: number) => {
    const box = { top: -window.innerHeight * 5, bottom: distance, height: window.innerHeight * 5 + distance } as DOMRect;
    vi.spyOn(host.querySelector("ol")!, "getBoundingClientRect").mockReturnValue(box);
    await act(async () => void window.dispatchEvent(new Event("scroll")));
  };
  /** 上へ送って古い分を読み足し、新しい側が落ちた会話 */
  const openTrimmed = async (world: World) => {
    const { host } = await open(world);
    // 開いた直後は数フレームのあいだ末尾に付け直すので、終わるのを待つ
    await advance(400);
    await scrollFlow(host, 5000);
    await older(host);
    expect(text(host)).not.toContain("発言 29。");
    return host;
  };
  /** サーバーが新しい発言を 1 つ受けた */
  const receive = (world: World, n: number, at: string) => {
    const tail = world.main.at(-1)!;
    world.main.push(...chunks([human(n)], tail.seq + 1, tail.offset + tail.length));
    world.session = sessionRow({ last_chunk_at: at });
  };

  it("上限で新しい方を落とし、末尾から離れている間は続きを読まず、押すと落とした所から読むか、最新のページへ戻る", async () => {
    const world = longWorld();
    const host = await openTrimmed(world);
    world.calls.length = 0;
    await advance(2000);
    expect(reads(world)).toEqual([]);

    click(buttonNamed(host, "新しいメッセージを読み込む"));
    await advance(0);
    await advance(0);
    expect(reads(world)).toMatchObject([{ direction: "newer" }]);
    expect(text(host)).toContain("発言 29。");
    expect(buttonNamed(host, "新しいメッセージを読み込む")).toBeUndefined();
    expect(buttonNamed(host, LATEST)).toBeUndefined();

    await older(host);
    world.calls.length = 0;
    // 読んでいないことと最新へ移る操作は、末尾から離れていても見える、下端に固定した領域に出る
    expect(buttonNamed(host.querySelector<HTMLElement>(".nd-chat-dock")!, LATEST)).toBeDefined();
    click(buttonNamed(host, LATEST));
    await advance(0);
    await advance(0);
    expect(reads(world)).toMatchObject([{ direction: "older", limit: 20 }]);
    expect(text(host)).toContain("発言 29。");
    expect(text(host)).not.toContain("発言 5。");
  });

  it("新しい側の行が落ちた後でも、会話の末尾へ送ると、最新の発言が出て、その後に届いた発言も出る（#3593）", async () => {
    const world = longWorld();
    const host = await openTrimmed(world);
    receive(world, 30, "2026-01-02T00:01:00.000Z");
    await advance(4000);
    expect(text(host)).not.toContain("発言 30");

    await scrollFlow(host, 0);
    await advance(2000);
    await advance(0);
    expect(text(host)).toContain("発言 30");
    expect(buttonNamed(host, LATEST)).toBeUndefined();
    receive(world, 31, "2026-01-02T00:02:00.000Z");
    await advance(2000);
    expect(text(host)).toContain("発言 31");
  });

  it("末尾に付いたまま自動の読み足しで上限に達しても、新しい側を読み直した後は、読み足しと読み直しを繰り返さない（#3593）", async () => {
    // 読み足しが会話の先頭に届いて止まらない長さにする
    const world = longWorld(60);
    const { host } = await open(world);
    await advance(400);
    // 流れの全体が、見えている高さに収まる（上端にも末尾にも近い）
    vi.spyOn(host.querySelector("ol")!, "getBoundingClientRect").mockReturnValue({ top: -window.innerHeight, bottom: 0, height: window.innerHeight } as DOMRect);
    await act(async () => void window.dispatchEvent(new Event("scroll")));
    await advance(4000);
    expect(text(host)).toContain("発言 59。");
    world.calls.length = 0;
    await advance(10_000);
    expect(reads(world).filter((item) => item["direction"] === "older")).toEqual([]);
    expect(text(host)).toContain("発言 59。");
  });

  it("会話の Worker へ送るときに例外が投げられても、次の間隔でまた読んで発言を出す（#3593）", async () => {
    let failures = 1;
    // 実物と同じ解釈をする Worker。初めの 1 回だけ、本文を送ると例外になる
    class FailingWorker implements WorkerLike {
      onmessage: WorkerLike["onmessage"] = null;
      onerror: WorkerLike["onerror"] = null;
      private readonly engine = createTranscriptEngine();
      postMessage(message: WorkerRequest): void {
        if (message.type === "append" && failures > 0) {
          failures -= 1;
          throw new Error("送れない");
        }
        const answer = this.engine.handle(message);
        if (answer !== null) void Promise.resolve().then(() => this.onmessage?.({ data: answer }));
      }
      terminate(): void {}
    }
    vi.stubGlobal("Worker", FailingWorker);
    try {
      const { host } = await open(worldOf({ main: chunks([human(1)], 1) }));
      expect(failures).toBe(0);
      expect(text(host)).not.toContain("発言 1");
      await advance(2000);
      expect(text(host)).toContain("発言 1");
    } finally {
      unmountAll();
      vi.unstubAllGlobals();
    }
  });

  it("「最終受信」が進んでも本文が決めた時間より長く増えないと、理由を見分ける値だけを失敗の記録に 1 回残す（#3593）", async () => {
    forgetFrontFailures();
    const world = longWorld();
    await openTrimmed(world);
    // 何も届いていない間は、増えなくても残さない
    await advance(BODY_STALL_MS * 2);
    expect(frontFailures().failures).toEqual([]);

    receive(world, 30, "2026-01-02T00:05:00.000Z");
    await advance(BODY_STALL_MS - 2000);
    expect(frontFailures().failures).toEqual([]);
    await advance(BODY_STALL_MS);
    expect(frontFailures().failures).toEqual([
      { operation: "local_messages.body", status: 0, reason: "not_growing", body: { newer_trimmed: true, read: 0 }, count: 1, first: expect.any(Number), last: expect.any(Number) },
    ]);
  });

  it("つながる会話の並びが入れ替わったら、今の会話の最新のページから読み直す", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const show = linkedTo(world);
    const { rerender } = render(show(["organizer-0", "organizer-1"]));
    await advance(0);
    await advance(0);
    world.calls.length = 0;
    rerender(show(["organizer-1", "organizer-0"]));
    await advance(2000);
    expect(reads(world)[0]).toMatchObject({ session_id: "organizer-0", direction: "older", limit: 20 });
  });

  it("続きの会話へ進んだ後に前の会話へ遅れて届いたら、最新のページから読み直す", async () => {
    const talks: Record<string, Chunk[]> = { "organizer-1": chunks([human(1)], 1), "next-1": chunks([human(2)], 1, 0, "fedcba9876543210-0") };
    const world = worldOf({ replies: { "local_messages.list": (item) => page(talks[String(item["session_id"])]!, item) } });
    const show = linkedTo(world);
    const { host, rerender } = render(show(["organizer-1"]));
    await advance(0);
    await advance(0);
    rerender(show(["organizer-1", "next-1"]));
    await advance(2000);
    // 続きの会話の初めの文は、引継ぎとして畳んで出る
    expect(text(host)).toContain("引継ぎの内容");
    talks["organizer-1"]!.push(...chunks([human(9)], 2, talks["organizer-1"]![0]!.length));
    world.calls.length = 0;
    await advance(2000);
    expect(reads(world)).toMatchObject([{ session_id: "organizer-1", direction: "newer" }, { session_id: "next-1", direction: "older", limit: 20 }]);
  });

  it("空の会話に初めての発言が届いたら出す", async () => {
    const world = worldOf();
    const { host } = await open(world);
    world.main.push(...chunks([human(1)], 1));
    await advance(2000);
    expect(text(host)).toContain("発言 1");
  });

  it("送った文とマシンの状態を読めなくても、会話は出し、次の読み直しで送った文を出す", async () => {
    const input = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000000001", question_id: null, answers: ["送った文"], state: "pending", created_at: "2026-01-02T00:00:00.000Z" };
    const world = worldOf({ main: chunks([human(1)], 1), inputs: [input], replies: { "local_inputs.list": () => ({ ok: false, status: 500 }), "machines.list": () => ({ ok: false, status: 500 }) } });
    const { host } = await open(world);
    expect([text(host).includes("発言 1"), text(host).includes("送った文")]).toEqual([true, false]);
    world.replies = {};
    await advance(2000);
    expect(text(host)).toContain("送った文");
  });

  it("端末のキャッシュを読めなくても、サーバーから読んで出す", async () => {
    const { device } = deviceOf();
    const broken = { ...device, readSnapshot: async () => Promise.reject(new Error("broken")) } as unknown as ScreenDevice;
    const { host } = await open(worldOf({ main: chunks([human(1)], 1) }), true, broken);
    expect(text(host)).toContain("発言 1");
  });

  it("ページを隠すと、間隔を待たずに、読んだ分を端末へ書く", async () => {
    const { device, stored } = deviceOf();
    const world = worldOf({ main: chunks([human(1)], 1) });
    await open(world, true, device);
    push(world, human(2));
    await advance(2000);
    const kept = () => [...stored].filter(([key]) => key.startsWith("local-messages")).map(([, value]) => (value as { items: unknown[] }).items.length);
    expect(kept()).toEqual([1]);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await advance(0);
    expect(kept()).toEqual([2]);
  });
});

describe("手元の問いにフロントから答える（#400）", () => {
  const INPUT = {
    questions: [
      { question: "どちらにしますか", header: "案", multiSelect: false, options: [{ label: "案 A", description: "速い方。#108 を見る" }, { label: "案 B", description: "", preview: "見本の 1 行目" }] },
      { question: "対象は", header: "対象", multiSelect: true, options: [{ label: "API" }, { label: "フロント" }, { label: "文書" }] },
    ],
  };
  const QUESTION = `${localQuestionDigest(localQuestionsOf(INPUT))}-1767000000000`;
  const asked = JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:00.000Z", message: { id: "msg-1", role: "assistant", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: INPUT }] } });
  const answeredLine = JSON.stringify({ type: "user", uuid: "u-2", timestamp: "2026-01-02T00:00:01.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_q", content: "案 B" }] } });
  const asking = (over: Row = {}): World => worldOf({ main: chunks([asked], 1000), session: sessionRow({ open_questions: [QUESTION], ...over }) });
  const option = (host: HTMLElement, label: string) => [...host.querySelectorAll(".nd-choice-item label")].find((l) => l.textContent === label)?.querySelector("input");
  const texts = (host: HTMLElement) => host.querySelectorAll('.nd-question-card .nd-field input');
  const step = (host: HTMLElement) => host.querySelector('[data-part="question-step"]')?.textContent;
  const press = async (host: HTMLElement, name: string) => {
    click(buttonNamed(host, name));
    await settle();
  };
  // 端末の保留の件の置き場。前に送った件は残っていない
  const records = { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} };
  const openWith = (world: World) => open(world, true, { ...deviceOf().device, records } as unknown as ScreenDevice);
  const sent = (world: World) => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item);

  it("上限で切った質問の残りの数と、全部を見る方法を出す。数の無い会話では、質問だけを今までどおり出す（#4046）", async () => {
    const note = (host: HTMLElement) => host.querySelector('[data-part="remaining"]')?.textContent;
    const cut = await openWith(asking({ open_questions_remaining: 3 }));
    expect(option(cut.host, "案 A")).toBeDefined();
    expect(note(cut.host)).toContain("ほかに 3 件あります。 回答を待つ質問は、PC のターミナルで全部見られます");
    const whole = await openWith(asking());
    expect(option(whole.host, "案 A")).toBeDefined();
    expect(note(whole.host)).toBeUndefined();
  });

  it("PC で許していない開発コンテナの会話では、答える欄も入力欄も出さず、質問の文と、答える場所と、PC で打つコマンドを出す。見出しも帯も回答待ちと出さない。許すと欄が出る（#794・#952）", async () => {
    const at = new Date(Date.now()).toISOString();
    const world = asking({ state: { kind: "asking", at } });
    world.machine = machineRow({ dev_container_input: false });
    const { host } = await openWith(world);
    expect(host.textContent).toContain("どちらにしますか");
    expect(host.querySelector('[data-part="dev-container-input"]')!.textContent).toContain("dev-containers input on");
    expect(host.querySelector('[data-part="dev-container-input"] [data-part="run-on-machine"]')?.textContent).toContain("acme-pc");
    expect(host.querySelector(".nd-composer")).toBeNull();
    expect(option(host, "案 A")).toBeFalsy();
    expect(buttonNamed(host, "回答を送信")).toBeUndefined();
    expect(host.querySelector('[data-part="answer-place"]')?.textContent).toBe("回答は PC のターミナルで行います");
    expect(host.querySelector(".nd-local-top")!.textContent).not.toContain("要対応");
    expect(host.querySelector(".nd-activity, [data-activity]")).toBeNull();
    world.machine = machineRow();
    await advance(2000);
    expect(host.querySelector('[data-part="dev-container-input"]')).toBeNull();
    expect(host.querySelector(".nd-composer")).not.toBeNull();
    expect(option(host, "案 A")).toBeTruthy();
    expect(host.querySelector('[data-part="answer-place"]')).toBeNull();
    expect(host.querySelector(".nd-local-top")!.textContent).toContain("要対応");
  });

  it("開いている問いのカードに選択肢と答える欄が 1 問ずつ出て、選んで送ると、問いの順の答えが手元へ渡す前として出る（#1811）", async () => {
    const world = asking();
    const { host } = await openWith(world);
    expect(step(host)).toBe("1 / 2");
    expect(option(host, "API")).toBeUndefined();
    expect(buttonNamed(host, "回答を送信")).toBeUndefined();
    expect(buttonNamed(host, "1 つ戻る")).toBeUndefined();
    click(option(host, "案 A"));
    click(buttonNamed(host, "次へ"));
    expect(step(host)).toBe("2 / 2");
    expect(option(host, "案 A")).toBeUndefined();
    click(option(host, "文書"));
    click(option(host, "API"));
    await press(host, "回答を送信");
    expect(sent(world)).toMatchObject([{ machine_id: MACHINE, container_id: "dev-0", session_id: "organizer-1", question_id: QUESTION, answers: ["案 A", "API, 文書"] }]);
    expect(host.textContent).toContain("PC への送信待ち");
    expect(buttonNamed(host, "回答を送信")).toBeUndefined();
    world.inputs = world.inputs.map((input) => ({ ...input, state: "delivered" }));
    await advance(2000);
    expect(host.textContent).toContain("PC の Claude Code が受け取りました");
  });

  it("選択肢の説明と見本が出て、説明の #番号はセッションのリポジトリの Issue へのリンクになる（#624）", async () => {
    const world = asking({ status: { schema: 1, workspace: { repository: "acme/web-app" } } });
    const { host } = await openWith(world);
    const card = host.querySelector(".nd-question-card");
    expect(card?.textContent).toContain("速い方。");
    expect(card?.querySelector('[data-part="preview"]')?.textContent).toBe("見本の 1 行目");
    expect(card?.querySelector("a[data-github-ref]")?.getAttribute("href")).toBe("https://github.com/acme/web-app/issues/108");
  });

  it("「質問する」で、問いの下書きが会話の入力欄に入る。書きかけがあれば後ろへ足す（#624）", async () => {
    const world = asking();
    const { host } = await openWith(world);
    const box = host.querySelector<HTMLTextAreaElement>(".nd-composer textarea");
    const asks = () => [...host.querySelectorAll<HTMLButtonElement>(".nd-question-card button")].filter((b) => b.textContent === "質問する");
    click(asks()[0]);
    await advance(0);
    expect(box?.value).toBe("「どちらにしますか」について質問です。");
    expect(document.activeElement).toBe(box);
    click(option(host, "案 A"));
    click(buttonNamed(host, "次へ"));
    click(asks()[0]);
    await advance(0);
    expect(box?.value).toBe("「どちらにしますか」について質問です。\n「対象は」について質問です。");
    expect(sent(world)).toEqual([]);
  });

  it("選択肢に無い答えを書ける。1 つだけ選ぶ問いでは、書くと選んだものが外れ、選ぶと書いた文が消える", async () => {
    const world = asking();
    const { host } = await openWith(world);
    click(option(host, "案 A"));
    typeInto(texts(host)[0], "別の案");
    expect(option(host, "案 A")?.checked).toBe(false);
    click(option(host, "案 B"));
    expect((texts(host)[0] as HTMLInputElement).value).toBe("");
    typeInto(texts(host)[0], "別の案");
    click(buttonNamed(host, "次へ"));
    click(option(host, "フロント"));
    typeInto(texts(host)[0], "設定");
    await press(host, "回答を送信");
    expect(sent(world).map((item) => item["answers"])).toEqual([["別の案", "フロント, 設定"]]);
  });

  it("答えていない問いからは次へ進まずに文言を出し、答えると消えて進む", async () => {
    const world = asking();
    const { host } = await openWith(world);
    click(buttonNamed(host, "次へ"));
    expect(host.textContent).toContain("どの質問にも回答してください");
    expect(step(host)).toBe("1 / 2");
    click(option(host, "案 A"));
    click(buttonNamed(host, "次へ"));
    expect(step(host)).toBe("2 / 2");
    expect(host.textContent).not.toContain("どの質問にも回答してください");
    await press(host, "回答を送信");
    expect(host.textContent).toContain("どの質問にも回答してください");
    expect(sent(world)).toEqual([]);
  });

  it("「1 つ戻る」で前の問いの答えを直せ、後の問いの答えも残ったまま、全部の答えを 1 回で送る（#1811）", async () => {
    const world = asking();
    const { host } = await openWith(world);
    click(option(host, "案 A"));
    click(buttonNamed(host, "次へ"));
    click(option(host, "文書"));
    click(buttonNamed(host, "1 つ戻る"));
    expect(step(host)).toBe("1 / 2");
    expect(option(host, "案 A")?.checked).toBe(true);
    click(option(host, "案 B"));
    click(buttonNamed(host, "次へ"));
    expect(option(host, "文書")?.checked).toBe(true);
    await press(host, "回答を送信");
    expect(sent(world).map((item) => item["answers"])).toEqual([["案 B", "文書"]]);
  });

  it("「おまかせ」は選んだ答えと書いた答えと一緒に選べず、AI が決めたものと分かる文で渡る（#1811）", async () => {
    const world = asking();
    const { host } = await openWith(world);
    click(option(host, "案 A"));
    click(option(host, "おまかせ"));
    expect(option(host, "案 A")?.checked).toBe(false);
    click(buttonNamed(host, "次へ"));
    click(option(host, "API"));
    typeInto(texts(host)[0], "設定");
    click(option(host, "おまかせ"));
    expect(option(host, "API")?.checked).toBe(false);
    expect((texts(host)[0] as HTMLInputElement).value).toBe("");
    click(option(host, "文書"));
    expect(option(host, "おまかせ")?.checked).toBe(false);
    click(option(host, "おまかせ"));
    await press(host, "回答を送信");
    const delegated = "おまかせ（AI が決めてください。決めたことは、AI が決めたこととして示してください）";
    expect(sent(world).map((item) => item["answers"])).toEqual([[delegated, delegated]]);
  });

  it("問いが 1 つなら、番号も「次へ」も出さずにそのまま送れる", async () => {
    const single = { questions: [INPUT.questions[0]] };
    const id = `${localQuestionDigest(localQuestionsOf(single))}-1767000000000`;
    const line = JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:00.000Z", message: { id: "msg-1", role: "assistant", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: single }] } });
    const world = worldOf({ main: chunks([line], 1000), session: sessionRow({ open_questions: [id] }) });
    const { host } = await openWith(world);
    expect(step(host)).toBeUndefined();
    expect(buttonNamed(host, "次へ")).toBeUndefined();
    click(option(host, "案 B"));
    await press(host, "回答を送信");
    expect(sent(world)).toMatchObject([{ question_id: id, answers: ["案 B"] }]);
  });

  it("渡す前の答えを取り下げると、もう一度答えられる", async () => {
    const world = asking();
    world.inputs = [{ input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000000001", question_id: QUESTION, answers: ["案 A", "API"], state: "pending", created_at: "2026-01-02T00:00:00.000Z" }];
    const { host } = await openWith(world);
    await press(host, "取り下げる");
    expect(world.calls.find((c) => c.name === "local_inputs.withdraw")?.item).toMatchObject({ machine_id: MACHINE, input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000000001" });
    expect(option(host, "案 A")).toBeDefined();
    expect(step(host)).toBe("1 / 2");
  });

  describe("書きかけを残す（#1040）", () => {
    const openAs = (world: World) => open(world, true, { ...deviceOf().device, records } as unknown as ScreenDevice, SESSION.userId);

    it("選びと書いた答えは、ページが外れて戻っても残る", async () => {
      const world = asking();
      const first = await openAs(world);
      click(option(first.host, "案 B"));
      click(buttonNamed(first.host, "次へ"));
      typeInto(texts(first.host)[0]!, "補足");
      unmountAll();
      const { host } = await openAs(world);
      expect(option(host, "案 B")?.checked).toBe(true);
      click(buttonNamed(host, "次へ"));
      expect((texts(host)[0] as HTMLInputElement).value).toBe("補足");
    });

    it("送った答えを取り下げて欄が戻っても、送る前の選びは出ない", async () => {
      const world = asking();
      const first = await openAs(world);
      click(option(first.host, "案 A"));
      click(buttonNamed(first.host, "次へ"));
      click(option(first.host, "API"));
      await press(first.host, "回答を送信");
      expect(sent(world)).toHaveLength(1);
      world.inputs = world.inputs.map((input) => ({ ...input, state: "withdrawn" }));
      unmountAll();
      const { host } = await openAs(world);
      expect(option(host, "案 A")?.checked).toBe(false);
      click(option(host, "案 A"));
      click(buttonNamed(host, "次へ"));
      expect(option(host, "API")?.checked).toBe(false);
    });
  });

  it("手元の端末で先に答えると、答える欄が消える。押すのが間に合っても、閉じたことを言って受け付けない", async () => {
    const world = asking();
    const { host } = await openWith(world);
    click(option(host, "案 A"));
    click(buttonNamed(host, "次へ"));
    click(option(host, "API"));
    world.session = sessionRow({ open_questions: [] });
    await press(host, "回答を送信");
    expect(host.textContent).toContain("PC のターミナルで先に回答したか、閉じられています");
    expect(world.inputs).toEqual([]);
    await advance(2000);
    expect(buttonNamed(host, "回答を送信")).toBeUndefined();
    expect(option(host, "案 A")).toBeUndefined();
    world.main.push(...chunks([answeredLine], 1001, world.main[0]!.length));
    await advance(2000);
    expect(host.textContent).toContain("回答済み");
  });

  it("開いていない問いと、レーンの会話の問いには、答える欄を出さない", async () => {
    for (const world of [asking({ open_questions: [`${"0".repeat(32)}-1`] }), asking({ role: "conductor" })]) {
      const { host } = await openWith(world);
      expect(host.textContent).toContain("どちらにしますか");
      expect(buttonNamed(host, "回答を送信")).toBeUndefined();
      expect(buttonNamed(host, "次へ")).toBeUndefined();
      unmountAll();
    }
  });
});

describe("会話の文", () => {
  const records = { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} };
  const openWith = (world: World, online = true) => open(world, online, { ...deviceOf().device, records } as unknown as ScreenDevice);
  const press = async (host: HTMLElement, name: string) => {
    click(buttonNamed(host, name));
    await settle();
  };
  const textarea = (host: HTMLElement) => host.querySelector<HTMLTextAreaElement>(".nd-composer textarea");
  const inputOf = (n: number, state: string, answers = [`文 ${n}`]): Row => ({ input_id: `inp_01935b4e-7c2a-7d10-8f3e-${String(n).padStart(12, "0")}`, question_id: null, answers, state, created_at: "2026-01-02T00:00:00.000Z" });
  const enter = (host: HTMLElement) => act(() => void textarea(host)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  const shown = (host: HTMLElement) => [...host.querySelectorAll("[data-message]")].map((m) => [m.querySelector(".nd-plain")?.textContent, m.getAttribute("data-message")]);
  // 会話の流れに出た、送った文の行の文と状態
  const rows = (host: HTMLElement) =>
    [...host.querySelectorAll('[data-part="sent-state"]')].map((state) => [state.closest("article")?.querySelector(".nd-unit-body")?.textContent?.replace("フロントから送信したメッセージ", ""), state.querySelector(".nd-badge")?.textContent?.slice(1)]);
  // フロントから送った文が、会話ログに載った行（待つ hook が渡した形）
  const screenLine = (text: string, timestamp = "2026-01-02T00:00:01.000Z") => {
    const content = `<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": （nd-factory のフロントから送った）\n${text}\n</system-reminder>`;
    return JSON.stringify({ type: "user", uuid: `s-${text}`, timestamp, origin: { kind: "task-notification" }, message: { role: "user", content } });
  };

  it("押した時点で欄が空になり、末尾に送信中の行が出る。PC が受け取ると送った、会話ログに載ると読んだと、同じ行のまま状態だけが変わる（#1044）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000) });
    const { host } = await openWith(world);
    typeInto(textarea(host), "テストも足して");
    click(buttonNamed(host, "送る"));
    // 確定を待たずに、欄を空にして行を出す
    expect(textarea(host)?.value).toBe("");
    expect(rows(host)).toEqual([["テストも足して", "送信中"]]);
    const row = host.querySelector('[data-part="sent-state"]')?.closest("li");
    await press(host, "送る");
    expect(world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toMatchObject([{ machine_id: MACHINE, container_id: "dev-0", session_id: "organizer-1", question_id: null, answers: ["テストも足して"] }]);
    expect(rows(host)).toEqual([["テストも足して", "送信中"]]);
    // 送るたびの知らせは出さない
    expect(host.textContent).not.toContain("メッセージを送信しました");
    world.inputs = world.inputs.map((input) => ({ ...input, state: "claimed" }));
    await advance(2000);
    expect(rows(host)).toEqual([["テストも足して", "送りました"]]);
    world.inputs = world.inputs.map((input) => ({ ...input, state: "delivered" }));
    await advance(2000);
    expect(rows(host)).toEqual([["テストも足して", "Claude が読みました"]]);
    world.main = [...world.main, ...chunks([screenLine("テストも足して")], 1001, encoder.encode(`${human(1)}\n`).length)];
    await advance(2000);
    expect(rows(host)).toEqual([["テストも足して", "Claude が読みました"]]);
    expect(text(host).split("テストも足して").length - 1).toBe(1);
    expect(host.querySelector('[data-part="sent-state"]')?.closest("li")).toBe(row);
  });

  it("Claude Code が会話ログで <status> を <\\status> に書き換えても、送った文の行は 1 つだけで、打ったとおりの文を出す（#1418）", async () => {
    const typed = "「流し始めました: <status>」の形で答えて";
    // 裏で待つ hook が渡した文を、Claude Code が知らせに包んで書いた行
    const content = '<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": （nd-factory のフロントから送った）\n「流し始めました: <\\status>」の形で答えて\n</system-reminder>';
    const logged = JSON.stringify({ type: "user", uuid: "s-1418", timestamp: "2026-01-02T00:00:01.000Z", origin: { kind: "task-notification" }, message: { role: "user", content } });
    const world = worldOf({ main: chunks([human(1), logged], 1000), inputs: [inputOf(1, "delivered", [typed])] });
    const { host } = await openWith(world);
    expect(rows(host)).toEqual([[typed, "Claude が読みました"]]);
    expect(text(host)).not.toContain("<\\status>");
    expect(text(host).split(typed).length - 1).toBe(1);
  });

  // 流れの行のうち、語を含むものを上から順に拾う
  const flowOrder = (host: HTMLElement, words: readonly string[]) => [...host.querySelectorAll(".nd-chat-flow > li")].flatMap((li) => words.filter((word) => li.textContent?.includes(word)));
  const answerLine = (n: number, timestamp: string) => JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp, message: { id: `m-${n}`, role: "assistant", model: "example-model", content: [{ type: "text", text: `答え ${n} です。` }] } });

  it("続けて送った文の発言が「送りました」の間に届いても、読んだ後に届いても、どの文も吹き出しは 1 つずつ（#1198）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000) });
    const { host } = await openWith(world);
    let offset = encoder.encode(`${human(1)}\n`).length;
    for (const [i, state] of (["claimed", "delivered"] as const).entries()) {
      const typed = `${i + 1} 回目に送った文です`;
      typeInto(textarea(host), typed);
      await press(host, "送る");
      world.inputs = world.inputs.map((input) => (input["answers"] as string[])[0] === typed ? { ...input, state, created_at: `2026-01-02T00:00:0${i * 2}.000Z` } : input);
      await advance(2000);
      expect(rows(host).at(-1)).toEqual([typed, state === "claimed" ? "送りました" : "Claude が読みました"]);
      // Claude Code は、文の後ろに空の行を挟んで閉じる
      const line = screenLine(`${typed}\n`, `2026-01-02T00:00:0${i * 2 + 1}.000Z`);
      world.main = [...world.main, ...chunks([line], 1001 + i, offset)];
      offset += encoder.encode(`${line}\n`).length;
      await advance(2000);
      expect(rows(host).at(-1)).toEqual([typed, "Claude が読みました"]);
    }
    expect(rows(host)).toHaveLength(2);
    for (const n of [1, 2]) expect(text(host).split(`${n} 回目に送った文です`).length - 1).toBe(1);
  });

  it("Stop hook の差し戻しで受け取った文は、画像の有無にかかわらず受け取った位置に並び、答えはその下に出る（#1272）", async () => {
    const at = (second: number) => `2026-01-02T00:00:${String(second).padStart(2, "0")}.000Z`;
    const withImage: Row = { ...inputOf(2, "delivered", ["画像を添えた文です"]), images: [{ image_id: "img_01935b4e-7c2a-7d10-8f3e-00000000e503", type: "image/png", bytes: 2048 }], created_at: at(10) };
    const lines = [human(1), screenLine("画像の無い文です\n", at(1)), answerLine(1, at(2)), screenLine(`画像を添えた文です\n[画像 1] /nd-relay/images/${String(withImage["input_id"])}/1.png\n`, at(11)), answerLine(2, at(12))];
    const { host } = await openWith(worldOf({ main: chunks(lines, 1000), inputs: [inputOf(1, "delivered", ["画像の無い文です"]), withImage] }));
    const words = ["画像の無い文です", "答え 1 です", "画像を添えた文です", "答え 2 です"];
    expect(flowOrder(host, words)).toEqual(words);
    expect(rows(host)).toHaveLength(2);
    expect(text(host)).not.toContain("/nd-relay/images/");
  });

  it("読んだ文を会話ログの発言に当てられなければ、送った時刻の位置に出し、文の中身を書かずに ID だけを 1 回ログに残す（#1272）", async () => {
    warned.length = 0;
    const { host } = await openWith(worldOf({ main: chunks([human(1), answerLine(1, "2026-01-02T00:00:02.000Z")], 1000), inputs: [inputOf(1, "delivered", ["会話ログに無い文です"])] }));
    await advance(4000);
    const words = ["会話ログに無い文です", "答え 1 です"];
    expect(flowOrder(host, words)).toEqual(words);
    expect(warned).toEqual([[expect.stringContaining("当てられず"), { input_ids: [inputOf(1, "")["input_id"]] }]]);
    expect(JSON.stringify(warned)).not.toContain("会話ログに無い文です");
  });

  // フロントが作ったコンテナの会話。渡す前の取り下げと、PC が受け取った後の取り消しと、応答の停止ができる
  describe("送信の取り消しと応答の停止（#765・#2374・#2375）", () => {
    const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
    const SENT = String(inputOf(3, "")["input_id"]);
    const STOP = String(inputOf(9, "")["input_id"]);
    const now = () => new Date().toISOString();
    const sentInput = (state: string, typed = "間違えた文", over: Row = {}): Row => ({ ...inputOf(3, state, [typed]), created_at: now(), ...over });
    const stopInput = (state: string): Row => ({ ...inputOf(9, state, []), interrupt: true, message_id: SENT, created_at: now() });
    const stateNow = (kind: string, over: Row = {}) => sessionRow({ container_id: SES, state: { kind, at: now() }, ...over });
    const callsOf = (world: World, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);
    const none = () => ({ ok: true, items: [], next_cursor: null });
    const alertOf = (host: HTMLElement) => host.querySelector('.nd-chat-dock [role="alert"]')?.textContent ?? null;
    const noteOf = (host: HTMLElement) => host.querySelector('[data-part="stop"]')?.textContent ?? null;
    const attached = (host: HTMLElement) => host.querySelectorAll(".nd-attached-images li").length;

    async function openHalt(kind: string, inputs: Row[] = [], { inputCancel = false, postForm = async () => true }: { inputCancel?: boolean; postForm?: () => Promise<boolean> } = {}) {
      const world = worldOf({ main: chunks([human(1)], 1000), session: stateNow(kind), machine: machineRow({ input_images: true, input_cancel: inputCancel }), inputs });
      world.replies = {
        "session_queues.list": none,
        "session_messages.list": none,
        "local_inputs.withdraw": () => {
          world.inputs = [sentInput("withdrawn")];
          return { ok: true, item: { input_id: SENT } };
        },
      };
      const screen = { ...io(true, { ...deviceOf().device, records } as unknown as ScreenDevice), postForm };
      const { host } = render(<LocalSession client={clientOf(world)} io={screen} frame={FRAME} machineId={MACHINE} containerId={SES} sessionId="organizer-1" self={null} />);
      await advance(0);
      await advance(0);
      return { world, host };
    }

    /** 作成の返事を、呼ぶまで待たせる */
    function holdCreate(world: World) {
      let give!: (reply: unknown) => void;
      const held = new Promise<unknown>((resolve) => (give = resolve));
      world.replies!["local_inputs.create"] = () => held;
      return async (first: unknown) => {
        give(first);
        await settle();
      };
    }
    const CREATED = { ok: true, item: { input_id: SENT } };

    /** 文を送り、作成の返事が来る前に取り消す */
    async function cancelBeforeReply(world: World, host: HTMLElement) {
      const give = holdCreate(world);
      typeInto(textarea(host), "間違えた文");
      await press(host, "送る");
      await press(host, "送信を取り消す");
      expect([textarea(host)?.value, callsOf(world, "local_inputs.withdraw")]).toEqual(["", []]);
      return give;
    }

    it("作成の返事の前に取り消し、作成が失敗したら、文を 1 つだけ戻し、取り下げは送らない", async () => {
      const { world, host } = await openHalt("waiting");
      const give = await cancelBeforeReply(world, host);
      await give({ ok: false, status: 409, reason: "question_closed" });
      expect([textarea(host)?.value, rows(host), callsOf(world, "local_inputs.withdraw")]).toEqual(["間違えた文", [], []]);
      expect(buttonNamed(host, "送信を取り消す")).toBeUndefined();
    });

    it("取り下げの返事を受け取れなくても、一覧で取り下げたと分かれば、文を 1 つだけ欄へ戻す", async () => {
      const { world, host } = await openHalt("working");
      world.replies!["local_inputs.withdraw"] = () => {
        world.inputs = [sentInput("withdrawn")];
        return { ok: false, status: 500, reason: "internal_error" };
      };
      const give = await cancelBeforeReply(world, host);
      await give(CREATED);
      // 受け取れなかった返事を確かめ直す間隔を進める
      for (let i = 0; i < 20 && textarea(host)?.value === ""; i += 1) {
        await advance(2000);
        await settle();
      }
      expect([textarea(host)?.value, rows(host)]).toEqual(["間違えた文", []]);
    });

    it("作成の返事の前に取り消しても、もう渡した後なら、そう出して文を戻さない", async () => {
      const { world, host } = await openHalt("waiting");
      world.replies!["local_inputs.withdraw"] = () => ({ ok: false, status: 409, reason: "already_delivered" });
      const give = await cancelBeforeReply(world, host);
      world.inputs = [sentInput("claimed")];
      await give(CREATED);
      await advance(2000);
      expect(alertOf(host)).toContain("もう渡した後なので取り消せません");
      expect([textarea(host)?.value, rows(host)]).toEqual(["", [["間違えた文", "送りました"]]]);
    });

    it("送信中の文を取り下げる前に渡っていたら、そう出して、書きかけだけを残す", async () => {
      const { world, host } = await openHalt("working", [sentInput("pending")]);
      world.replies!["local_inputs.withdraw"] = () => ({ ok: false, status: 409, reason: "already_delivered" });
      typeInto(textarea(host), "書きかけ");
      await press(host, "送信を取り消す");
      expect(alertOf(host)).toContain("もう渡した後なので取り消せません");
      expect(textarea(host)?.value).toBe("書きかけ");
    });

    it("作成の返事の前に取り消すと、返事が来てから取り下げ、文が書きかけの後ろへ 1 つだけ戻る。応答は止めず、次の Esc で止める", async () => {
      const { world, host } = await openHalt("working");
      const give = await cancelBeforeReply(world, host);
      typeInto(textarea(host), "書きかけ");
      expect([noteOf(host), buttonNamed(host, "送信を取り消す")?.disabled]).toEqual([expect.stringContaining("送信を取り消しています"), true]);
      await give(CREATED);
      await advance(2000);
      expect(callsOf(world, "local_inputs.withdraw")).toMatchObject([{ input_id: SENT }]);
      expect([textarea(host)?.value, rows(host), buttonNamed(host, "送る")?.disabled]).toEqual(["書きかけ\n間違えた文", [], false]);
      expect(callsOf(world, "local_inputs.interrupt")).toEqual([]);
      act(() => void textarea(host)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      await settle();
      expect(callsOf(world, "local_inputs.interrupt")).toHaveLength(1);
      expect(textarea(host)?.value).toBe("書きかけ\n間違えた文");
    });

    it("応答を止めると、止まるまで「止めています」を出して欄へフォーカスを戻し、終わると結果を出し、続けて送れる。空の Enter では止めない", async () => {
      const { world, host } = await openHalt("working");
      enter(host);
      // 空の文を断る案内が消えるまで
      await advance(5000);
      expect(callsOf(world, "local_inputs.interrupt")).toEqual([]);
      world.replies!["local_inputs.interrupt"] = () => {
        world.inputs = [stopInput("pending")];
        return { ok: true, item: { input_id: STOP } };
      };
      buttonNamed(host, "応答を止める")!.focus();
      await press(host, "応答を止める");
      expect([noteOf(host), host.querySelector('[data-part="stop"]')?.getAttribute("role")]).toEqual([expect.stringContaining("応答を止めています"), "status"]);
      expect([buttonNamed(host, "応答を止める")?.disabled, document.activeElement === textarea(host)]).toEqual([true, true]);
      expect(callsOf(world, "local_inputs.interrupt")).toMatchObject([{ container_id: SES, session_id: "organizer-1" }]);
      world.session = stateNow("waiting");
      world.inputs = [stopInput("delivered")];
      await advance(4000);
      expect(noteOf(host)).toContain("応答を止めました");
      typeInto(textarea(host), "続けて");
      await press(host, "送る");
      expect(callsOf(world, "local_inputs.create")).toMatchObject([{ answers: ["続けて"] }]);
    });

    it("「送る」から応答の終わりまで、止めるボタンが 1 回も消えない（#2375）", async () => {
      const { world, host } = await openHalt("waiting", [], { inputCancel: true });
      const halt = () => host.querySelector<HTMLButtonElement>(".nd-halt button");
      const give = holdCreate(world);
      typeInto(textarea(host), "間違えた文");
      await press(host, "送る");
      expect(halt()?.textContent).toBe("送信を取り消す");
      // ここから、ボタンが無くなった描画を 1 回でも見たら残す
      let gone = false;
      const seen = new MutationObserver(() => void (gone ||= halt() === null));
      seen.observe(host, { childList: true, subtree: true });
      world.inputs = [sentInput("pending")];
      await give(CREATED);
      expect(rows(host)).toEqual([["間違えた文", "送信中"]]);
      world.inputs = [sentInput("claimed")];
      await advance(4000);
      expect([rows(host), halt()?.disabled]).toEqual([[["間違えた文", "送りました"]], false]);
      // 会話に載ったが、応答が始まったことはまだ届いていない
      world.main = chunks([human(1), screenLine("間違えた文", now())], 1000);
      world.inputs = [sentInput("delivered")];
      await advance(4000);
      expect([halt()?.textContent, halt()?.disabled]).toEqual(["応答を止める", false]);
      world.session = stateNow("working", { state: { kind: "working", at: now(), since: now() } });
      await advance(6000);
      expect(host.querySelector('.nd-activity[data-activity="thinking"]')).not.toBeNull();
      expect([halt()?.disabled, gone]).toEqual([false, false]);
      seen.disconnect();
      world.session = stateNow("waiting");
      await advance(6000);
      expect(halt()).toBeNull();
    });

    it("中継が会話を切り替えた後は、今の会話の応答を止め、文も今の会話へ送る", async () => {
      const { world, host } = await openHalt("waiting");
      world.others = [stateNow("ended")];
      world.session = stateNow("working", { session_id: "next-1", continues: "organizer-1", started_at: now() });
      await advance(4000);
      await press(host, "応答を止める");
      expect(callsOf(world, "local_inputs.interrupt")).toMatchObject([{ container_id: SES, session_id: "next-1" }]);
      typeInto(textarea(host), "続けて");
      await press(host, "送る");
      expect(callsOf(world, "local_inputs.create")).toMatchObject([{ session_id: "next-1", answers: ["続けて"] }]);
    });

    describe("画像を添えた文", () => {
      beforeEach(() => {
        vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close: () => {} }));
        Object.assign(URL, { createObjectURL: () => "blob:example", revokeObjectURL: () => {} });
      });
      afterEach(() => void vi.unstubAllGlobals());

      const sendWithImage = async (host: HTMLElement) => {
        const file = new File([new Uint8Array([1])], "shot.png", { type: "image/png" });
        act(() => void textarea(host)!.dispatchEvent(Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { files: [file], getData: () => "" } })));
        await settle();
        expect(attached(host)).toBe(1);
        typeInto(textarea(host), "この画像を見て");
        await press(host, "送る");
        expect(attached(host)).toBe(0);
      };

      it("作成の返事の前に取り消すと、画像も欄へ戻る", async () => {
        const { world, host } = await openHalt("waiting");
        const give = holdCreate(world);
        await sendWithImage(host);
        await press(host, "送信を取り消す");
        await give(CREATED);
        expect([textarea(host)?.value, attached(host), rows(host)]).toEqual(["この画像を見て", 1, []]);
      });

      it("画像を送っている途中に取り消すと、送り終わるのを待たず、文を作らずに、文と画像を欄へ戻す", async () => {
        const { world, host } = await openHalt("waiting", [], { postForm: () => new Promise(() => {}) });
        await sendWithImage(host);
        await press(host, "送信を取り消す");
        expect([textarea(host)?.value, attached(host), callsOf(world, "local_inputs.create")]).toEqual(["この画像を見て", 1, []]);
        expect(host.querySelector(".nd-composer")?.textContent).not.toContain("画像を送れませんでした");
      });

      it.each([
        ["出る前", false],
        ["出た後", true],
      ])("作成の返事の後、一覧に%sに取り消すと、文だけが書きかけの後ろへ戻り、画像は戻らないことを出す", async (_name, listed) => {
        const { world, host } = await openHalt("working");
        world.replies!["local_inputs.create"] = () => {
          if (listed) world.inputs = [sentInput("pending", "この画像を見て", { images: [{ image_id: "img_01935b4e-7c2a-7d10-8f3e-00000000e301", type: "image/png", bytes: 1 }] })];
          return CREATED;
        };
        await sendWithImage(host);
        typeInto(textarea(host), "書きかけ");
        await press(host, "送信を取り消す");
        expect(host.querySelector(".nd-composer")?.textContent).toContain("画像は戻らないので、もう一度添えてください");
        expect([textarea(host)?.value, attached(host), rows(host)]).toEqual(["書きかけ\nこの画像を見て", 0, []]);
      });
    });

    describe("PC が受け取った後の文", () => {
      /** 停止を受けたら、一覧の文と停止の結果を after に替える */
      const interruptTo = (world: World, after: () => Row[]) => {
        world.replies!["local_inputs.interrupt"] = () => {
          world.inputs = after();
          return { ok: true, item: { input_id: STOP } };
        };
      };

      it("会話がまだ受け取っていなければ、PC の結果を待って行を消し、文を書きかけの後ろへ 1 つだけ戻す", async () => {
        const { world, host } = await openHalt("working", [sentInput("claimed")], { inputCancel: true });
        interruptTo(world, () => [sentInput("claimed"), stopInput("pending")]);
        typeInto(textarea(host), "書きかけ");
        await press(host, "送信を取り消す");
        expect(callsOf(world, "local_inputs.interrupt")).toMatchObject([{ message_id: SENT }]);
        expect(host.querySelector('[data-part="stop"]')?.textContent).toContain("送信を取り消しています");
        expect([buttonNamed(host, "送信を取り消す")?.disabled, textarea(host)?.value]).toEqual([true, "書きかけ"]);
        world.inputs = [sentInput("withdrawn"), stopInput("delivered")];
        await advance(2000);
        expect([textarea(host)?.value, rows(host)]).toEqual(["書きかけ\n間違えた文", []]);
        expect(buttonNamed(host, "応答を止める")?.disabled).toBe(false);
      });

      it("取り下げる前に PC が受け取っていたら、エラーを出さずに、続けて PC の側で取り消す", async () => {
        const { world, host } = await openHalt("waiting", [sentInput("pending")], { inputCancel: true });
        world.replies!["local_inputs.withdraw"] = () => ({ ok: false, status: 409, reason: "already_delivered" });
        interruptTo(world, () => [sentInput("withdrawn"), stopInput("delivered")]);
        await press(host, "送信を取り消す");
        await settle();
        await advance(2000);
        expect(callsOf(world, "local_inputs.interrupt")).toMatchObject([{ message_id: SENT }]);
        expect([textarea(host)?.value, alertOf(host)]).toEqual(["間違えた文", null]);
      });

      it("読んだ後に応答を止めると、文は会話に残り、書きかけの後ろへも写す", async () => {
        const { world, host } = await openHalt("waiting", [sentInput("delivered")], { inputCancel: true });
        interruptTo(world, () => [sentInput("delivered"), stopInput("delivered")]);
        typeInto(textarea(host), "書きかけ");
        await press(host, "応答を止める");
        await advance(2000);
        expect([textarea(host)?.value, rows(host)]).toEqual(["書きかけ\n間違えた文", [["間違えた文", "Claude が読みました"]]]);
      });

      it("Claude が読み、応答がもう終わっていたら、取り消したと出さずに応答が終わっていたことを出し、文を写さない", async () => {
        const { world, host } = await openHalt("waiting", [sentInput("claimed")], { inputCancel: true });
        interruptTo(world, () => [sentInput("delivered"), stopInput("failed")]);
        await press(host, "送信を取り消す");
        await advance(2000);
        expect(host.querySelector('[data-part="stop"]')?.textContent).toContain("応答は終わっていました");
        expect(host.querySelector(".nd-composer")?.textContent).not.toContain("送信を取り消しました");
        expect(textarea(host)?.value).toBe("");
      });

      it("受け取れない版の nd ランタイムでは、取り消すボタンを出さず、Esc でも何も送らない", async () => {
        const { world, host } = await openHalt("waiting", [sentInput("claimed")]);
        expect([rows(host), host.querySelector(".nd-halt")]).toEqual([[["間違えた文", "送りました"]], null]);
        act(() => void textarea(host)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
        await settle();
        expect([callsOf(world, "local_inputs.interrupt"), alertOf(host)]).toEqual([[], null]);
      });
    });
  });

  it("送れなかったときは、欄に文を戻し、理由を出す（#1044）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000), createRejected: "question_closed" });
    const { host } = await openWith(world);
    typeInto(textarea(host), "届かない文");
    await press(host, "送る");
    expect(world.calls.filter((c) => c.name === "local_inputs.create")).toHaveLength(1);
    expect(textarea(host)?.value).toBe("届かない文");
    expect(rows(host)).toEqual([]);
    expect(host.querySelector('.nd-dock-line[data-part="note"][role="alert"]')?.textContent).not.toBe("");
  });

  it.each([true, false])("待っても通らない上限で断られたら、入力欄の上の行に理由を出し、API が値を返したときだけ、今の値・上限・減らし方を開いて見せる（値あり: %s）", async (isTold) => {
    const { capacity, ...bare } = refusedAtLimit("too_many_secrets", 65, 64);
    const world = worldOf({ main: chunks([human(1)], 1000), replies: { "local_inputs.create": () => (isTold ? { ...bare, capacity } : bare) } });
    const { host } = await openWith(world);
    typeInto(textarea(host), "届かない文");
    await press(host, "送る");
    const line = host.querySelector('.nd-dock-line[data-part="note"][role="alert"]')!;
    expect(line.querySelector("summary")?.textContent).toContain("64 件までです");
    expect([line.querySelector("details")?.open, capacityTextOf(line)]).toEqual(isTold ? [true, capacityWords(capacity)] : [false, undefined]);
  });

  it("版が古いと断られたら、文を欄に残し、理由の横に次の一手を出す（#3657）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000), createRejected: "runtime_outdated" });
    const { host } = await openWith(world);
    typeInto(textarea(host), "届かない文");
    await press(host, "送る");
    const link = host.querySelector('.nd-dock-line[data-part="note"] a');
    expect([link?.textContent, link?.getAttribute("target")]).toEqual(["nd ランタイムを更新する", "_blank"]);
    expect(textarea(host)?.value).toBe("届かない文");
    expect(world.calls.filter((c) => c.name === "local_inputs.create")).toHaveLength(1);
  });

  describe("画像を添えて送る（#1045）", () => {
    const openWithImage = async (received: boolean) => {
      vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close: () => {} }));
      Object.assign(URL, { createObjectURL: () => "blob:example", revokeObjectURL: () => {} });
      const world = worldOf({ main: chunks([human(1)], 1000), machine: machineRow({ input_images: true }) });
      const posted: { url: string; form: [string, unknown][] }[] = [];
      const postForm = async (url: string, form: FormData) => {
        posted.push({ url, form: [...form.entries()] });
        return received;
      };
      const view = render(<LocalSession client={clientOf(world)} io={{ ...io(true, { ...deviceOf().device, records } as unknown as ScreenDevice), postForm }} frame={FRAME} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" self={null} />);
      await advance(0);
      await advance(0);
      const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
      act(() => void textarea(view.host)!.dispatchEvent(Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { files: [file], getData: () => "" } })));
      await press(view.host, "画像を添える");
      typeInto(textarea(view.host), "これを見て");
      await press(view.host, "送る");
      return { world, posted, file, host: view.host };
    };
    afterEach(() => void vi.unstubAllGlobals());

    it("画像を送り先へ直に送り終えてから、画像の ID を付けて文を作る", async () => {
      const { world, posted, file, host } = await openWithImage(true);
      const ids = { machine_id: MACHINE, container_id: "dev-0", session_id: "organizer-1" };
      expect(world.calls.filter((c) => c.name === "local_input_images.create").map((c) => c.item)).toMatchObject([
        { ...ids, images: [{ type: "image/png", bytes: 3, sha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81" }] },
      ]);
      // S3 は file より後の欄を読まないので、file を最後に入れる
      expect(posted).toEqual([{ url: "https://amzn-s3-demo-bucket.example.com/", form: [["key", "k-0"], ["file", file]] }]);
      expect(world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toMatchObject([{ ...ids, question_id: null, answers: ["これを見て"], images: ["img_01935b4e-7c2a-7d10-8f3e-000000000000"] }]);
      expect(rows(host)).toEqual([["これを見て画像 1", "送信中"]]);
    });

    it("画像を送れなければ文を作らず、理由を出して、文と画像を欄へ戻す", async () => {
      const { world, host } = await openWithImage(false);
      expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(false);
      expect(textarea(host)?.value).toBe("これを見て");
      expect(host.querySelectorAll(".nd-attached-images li")).toHaveLength(1);
      expect(host.querySelector('.nd-composer [role="alert"]')?.textContent).toContain("画像を送れませんでした");
      expect(rows(host)).toEqual([]);
    });
  });

  it("別のマシンに同じ置き場と ID の会話があっても、読む・送る・端末に残すのどれも、開いているマシンだけに行う（#403）", async () => {
    const other = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
    const { device, stored } = deviceOf();
    const withRecords = { ...device, records } as unknown as ScreenDevice;
    const worlds: Record<string, World> = {
      [MACHINE]: worldOf({ main: chunks([human(1)], 1) }),
      [other]: worldOf({ main: chunks([human(2)], 1), session: sessionRow({ machine_id: other }), machine: machineRow({ machine_id: other, name: "other-pc" }) }),
    };
    const show = (machineId: string, online = true) => (
      <LocalSessionScreen client={online ? clientOf(worlds[machineId]!) : OFFLINE} io={io(online, withRecords)} params={{ machineId, containerId: "dev-0", sessionId: "organizer-1" }} frame={FRAME} {...({} as Pick<RouteScreenProps<"R17">, "role" | "self">)} />
    );
    const view = render(show(MACHINE));
    await advance(0);
    await advance(0);
    typeInto(textarea(view.host), "1 台目への書きかけ");
    // 同じページのまま、URL のマシンだけが変わる
    view.rerender(show(other));
    await advance(0);
    await advance(0);
    expect(text(view.host)).toContain("other-pc › dev-0");
    expect(text(view.host)).toContain("発言 2");
    expect(text(view.host)).not.toContain("発言 1");
    expect(textarea(view.host)?.value).toBe("");
    typeInto(textarea(view.host), "2 台目へ");
    await press(view.host, "送る");
    expect(worlds[other]!.inputs.map((input) => input["answers"])).toEqual([["2 台目へ"]]);
    expect(worlds[MACHINE]!.inputs).toEqual([]);
    const scoped = worlds[other]!.calls.filter((c) => c.name !== "machines.list");
    expect(new Set(scoped.map((c) => c.item["machine_id"]))).toEqual(new Set([other]));
    unmountAll();
    await advance(0);
    expect([...stored.keys()].filter((key) => key.startsWith("local-messages:")).sort()).toEqual([MACHINE, other].map((id) => `local-messages:${id}/dev-0/organizer-1`));
    const offline = render(show(MACHINE, false));
    await advance(0);
    await advance(0);
    expect(text(offline.host)).toContain("発言 1");
    expect(text(offline.host)).not.toContain("発言 2");
  });

  describe("書きかけを残す（#1040）", () => {
    const openAs = (world: World, self: string | null = SESSION.userId) => open(world, true, { ...deviceOf().device, records } as unknown as ScreenDevice, self);

    it("書きかけの文は、会話のページが外れて戻っても欄に残る", async () => {
      const world = worldOf({ main: chunks([human(1)], 1000) });
      const first = await openAs(world);
      typeInto(textarea(first.host), "書きかけの文");
      unmountAll();
      const { host } = await openAs(world);
      expect(textarea(host)?.value).toBe("書きかけの文");
    });

    it("会話を替えると、それぞれの会話の書きかけが出る", async () => {
      const worlds: Record<string, World> = {
        "organizer-1": worldOf({ main: chunks([human(1)], 1000) }),
        "organizer-2": worldOf({ main: chunks([human(2)], 1000), session: sessionRow({ session_id: "organizer-2" }) }),
      };
      const withRecords = { ...deviceOf().device, records } as unknown as ScreenDevice;
      const show = (sessionId: string) => (
        <LocalSessionScreen client={clientOf(worlds[sessionId]!)} io={io(true, withRecords)} params={{ machineId: MACHINE, containerId: "dev-0", sessionId }} frame={FRAME} self={SESSION.userId} {...({} as Pick<RouteScreenProps<"R17">, "role">)} />
      );
      const view = render(show("organizer-1"));
      await advance(0);
      await advance(0);
      typeInto(textarea(view.host), "1 つ目の会話へ");
      view.rerender(show("organizer-2"));
      await advance(0);
      await advance(0);
      expect(text(view.host)).toContain("発言 2");
      expect(textarea(view.host)?.value).toBe("");
      typeInto(textarea(view.host), "2 つ目の会話へ");
      view.rerender(show("organizer-1"));
      await advance(0);
      await advance(0);
      expect(textarea(view.host)?.value).toBe("1 つ目の会話へ");
      view.rerender(show("organizer-2"));
      await advance(0);
      await advance(0);
      expect(textarea(view.host)?.value).toBe("2 つ目の会話へ");
    });

    it("送った文は、ページが外れて戻っても欄に残らない", async () => {
      const world = worldOf({ main: chunks([human(1)], 1000) });
      const first = await openAs(world);
      typeInto(textarea(first.host), "送る文");
      await press(first.host, "送る");
      expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(true);
      unmountAll();
      const { host } = await openAs(world);
      expect(textarea(host)?.value).toBe("");
    });

    it("ほかの利用者でサインインし直したタブでは、前の人の書きかけを出さない", async () => {
      const world = worldOf({ main: chunks([human(1)], 1000) });
      const first = await openAs(world);
      typeInto(textarea(first.host), "前の人の書きかけ");
      unmountAll();
      const other = await openAs(world, "usr_example-b");
      expect(textarea(other.host)?.value).toBe("");
      unmountAll();
      // 次の人が開いた時点で消えるので、前の人に戻っても出ない
      const again = await openAs(world);
      expect(textarea(again.host)?.value).toBe("");
    });
  });

  it("開き直しても前に送った文が出て、渡す前なら取り下げて欄へ戻せる。渡し始めた文は取り下げられない", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000), inputs: [inputOf(1, "delivered"), inputOf(2, "failed"), inputOf(3, "pending")] });
    const { host } = await openWith(world);
    expect(shown(host)).toEqual([["文 2", "failed"], ["文 3", "pending"]]);
    await press(host, "送信を取り消す");
    expect(textarea(host)?.value).toBe("文 3");
    expect(world.calls.find((c) => c.name === "local_inputs.withdraw")?.item).toMatchObject({ machine_id: MACHINE, input_id: inputOf(3, "")["input_id"] });
    expect(shown(host)).toEqual([["文 2", "failed"]]);
    world.inputs = [inputOf(4, "claimed")];
    unmountAll();
    const again = await openWith(world);
    expect(rows(again.host)).toEqual([["文 4", "送りました"]]);
    expect(buttonNamed(again.host, "送信を取り消す")).toBeUndefined();
  });

  it("渡せなかった文は、届いていないと確かかで文言を分け、書きかけの後ろへ戻すか消せる。停止中は消すだけを出す（#849）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000), inputs: [{ ...inputOf(1, "failed"), failure: "not_delivered" }, { ...inputOf(2, "failed"), failure: "unconfirmed" }, inputOf(3, "failed")] });
    const { host } = await openWith(world);
    const labels = () => [...host.querySelectorAll("[data-message] .nd-badge")].map((badge) => badge.textContent?.includes("Claude に届いていません"));
    expect(labels()).toEqual([true, false, false]);
    typeInto(textarea(host), "書きかけ");
    await press(host, "もう一度送る");
    expect(textarea(host)?.value).toBe("書きかけ\n文 1");
    expect(shown(host)).toEqual([["文 2", "failed"], ["文 3", "failed"]]);
    await press(host, "消す");
    expect(shown(host)).toEqual([["文 3", "failed"]]);
    // 人が送るまで、同じ文を送らない
    expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(false);
    world.session = sessionRow({ place_state: "stopped" });
    await advance(2000);
    expect(buttonNamed(host, "もう一度送る")).toBeUndefined();
    await press(host, "消す");
    expect(shown(host)).toEqual([]);
  });

  describe("渡せなかった文があるとき（#3592）", () => {
    const answerLine = (n: number, second: number) => human(n).replace("00:00:00.000Z", `00:00:${String(second).padStart(2, "0")}.000Z`);
    const failedAt = (n: number, second: number, over: Row = {}): Row => ({ ...inputOf(n, "failed"), created_at: `2026-01-02T00:00:${String(second).padStart(2, "0")}.000Z`, failure: "not_delivered", ...over });

    it("末尾から離れている間に届いた発言だけを「新しい発言 N 件」に数える", async () => {
      // 末尾に、渡せなかった文と送信中の文が並んでいる
      const world = worldOf({ main: chunks([human(1)], 1), inputs: [failedAt(1, 5), { ...inputOf(2, "pending"), created_at: "2026-01-02T00:00:06.000Z" }] });
      const { host } = await openWith(world);
      await advance(400);
      vi.spyOn(host.querySelector("ol")!, "getBoundingClientRect").mockReturnValue({ bottom: window.innerHeight + 500 } as DOMRect);
      await act(async () => void window.dispatchEvent(new Event("scroll")));
      const tail = world.main.at(-1)!;
      world.main.push(...chunks([answerLine(2, 10), answerLine(3, 20)], 2, tail.offset + tail.length));
      world.inputs = [...world.inputs, failedAt(3, 15)];
      await advance(2000);
      expect(buttonNamed(host, "新しい発言 2 件")).toBeDefined();
    });

    it("返事の要らない知らせは、待っていても渡せなくても、会話の中と入力欄の上に出ない。人の文は出る（#3601）", async () => {
      const notice = (n: number, over: Row = {}) => failedAt(n, n, { origin: "ask_conversation", answers: [`見本の知らせ ${n}（知らせだけで、返事は要りません）。`], ...over });
      const world = worldOf({ main: chunks([human(1), answerLine(2, 30)], 1), inputs: [notice(1), notice(2, { failure: "unconfirmed" }), notice(3, { state: "pending" }), notice(4, { state: "pending" })] });
      const { host } = await openWith(world);
      expect(host.textContent).not.toContain("見本の知らせ");
      expect(buttonNamed(host, "もう一度送る")).toBeUndefined();
      expect(buttonNamed(host, "送信を取り消す")).toBeUndefined();
      world.inputs = [...world.inputs, failedAt(5, 5)];
      await advance(2000);
      expect(shown(host)).toEqual([["文 5", "failed"]]);
    });
  });

  it("停止中も、待っている文を取り下げられる（#849）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000), session: sessionRow({ place_state: "stopped" }), inputs: [inputOf(1, "pending")] });
    const { host } = await openWith(world);
    await press(host, "送信を取り消す");
    expect(shown(host)).toEqual([]);
    world.session = sessionRow();
    await advance(2000);
    expect(textarea(host)?.value).toBe("文 1");
  });

  it("処理の途中では、区切りで読まれることを欄の中の薄い文に出し、停止中は欄を出さずに再開を案内する", async () => {
    const at = "2026-01-02T00:00:00.000Z";
    const world = worldOf({ main: chunks([human(1)], 1000) });
    const { host } = await openWith(world);
    // ふだんは案内を出さず、送信のキーはボタンの説明で読める
    expect(host.querySelector(".nd-dock-line, .nd-dock-text")).toBeNull();
    expect(textarea(host)?.getAttribute("aria-describedby")).toBeNull();
    expect(buttonNamed(host, "送る")?.title).toBe("Enter で送信・Shift+Enter で改行");
    world.session = sessionRow({ state: { kind: "working", at } });
    await advance(2000);
    expect(textarea(host)?.placeholder).toContain("区切りで読まれます");
    for (const over of [{ state: { kind: "ended", at } }, { place_state: "stopped" }]) {
      world.session = sessionRow(over);
      await advance(2000);
      expect(textarea(host)).toBeNull();
      expect(host.querySelector(".nd-composer")?.textContent).toContain("停止中のセッションです");
    }
  });

  it("目安の時間を過ぎても届かない文があれば、当てはまる理由を、最後の行に 1 つだけ出す（#764・#1044）", async () => {
    const at = "2026-01-02T00:00:00.000Z";
    const world = worldOf({ main: chunks([human(1)], 1000), inputs: [inputOf(1, "pending"), { ...inputOf(2, "pending"), created_at: "2999-01-01T00:00:00.000Z" }] });
    const { host } = await openWith(world);
    const reasons = () => [...host.querySelectorAll('[data-part="sent-state"] .nd-note')].map((p) => p.textContent);
    const cases: [Row, Row, string, string[]?][] = [
      [{ kind: "working", at }, {}, "Claude が読むのは、次のツールの切れ目か応答の終わりです"],
      [{ kind: "waiting", at }, {}, "PC が受け取るのを待っています"],
      [{ kind: "asking", at }, {}, "質問への回答を待っています", ["q_1"]],
      // `ndf ask` の質問を待つ間は会話が止まらない（#763）
      [{ kind: "asking", at }, {}, "回答を待たずに渡します"],
      [{ kind: "waiting", at, terminal_waiting: true }, {}, "Claude Code が確認の画面で止まっているため、まだ届いていません"],
      [{ kind: "working", at }, { state: "offline" }, "PC がオフラインです"],
      [{ kind: "working", at }, { paused: true }, "一時停止しています"],
    ];
    for (const [state, machine, expected, open_questions = []] of cases) {
      world.session = sessionRow({ state, open_questions });
      world.machine = machineRow(machine);
      await advance(2000);
      expect(reasons()).toEqual([expect.stringContaining(expected)]);
    }
    world.inputs = [inputOf(1, "delivered")];
    await advance(2000);
    expect(reasons()).toEqual([]);
  });

  // 枠の一覧が、この会話の回答待ちを持っているとき
  const openWaiting = async (world: World, kinds: readonly BellItem["kind"][]) => {
    const item = (kind: BellItem["kind"]) =>
      ({ kind, key: `${kind}:1`, title: null, session: null, machine: "acme-pc", since: null, to: "/", sessionKey: null, place: { machine_id: MACHINE, container_id: "dev-0", session_id: "organizer-1" }, about: { type: kind } }) as unknown as BellItem;
    const view = render(
      <SessionFeedContext value={{ ...NO_FEED, bell: kinds.map(item) }}>
        <LocalSession client={clientOf(world)} io={io()} frame={FRAME} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" />
      </SessionFeedContext>,
    );
    await advance(0);
    await advance(0);
    return view;
  };
  const answerLink = (host: HTMLElement) => host.querySelector('.nd-queue-band [data-group="answer"]');
  const dockLines = (host: HTMLElement) => [...host.querySelectorAll(".nd-activity, .nd-dock-line, .nd-dock-text")].map((line) => line.getAttribute("data-part") ?? line.getAttribute("data-activity"));

  it("確認の画面で止まった会話は、上の帯の回答待ちで知らせ、入力欄の上には出さない。PC が受け取った文は送ったと出す（#903・#951・#1044）", async () => {
    const state = { kind: "waiting", at: new Date().toISOString(), terminal_waiting: true };
    const { host } = await openWaiting(worldOf({ main: chunks([human(1)], 1000), session: sessionRow({ state }), inputs: [inputOf(1, "claimed")] }), ["permission"]);
    expect(answerLink(host)?.textContent).toBe("回答待ち 1");
    expect(answerLink(host)?.getAttribute("href")).toBe("/approvals?item=permission%3A1");
    expect(dockLines(host)).toEqual([]);
    expect(rows(host)).toEqual([["文 1", "送りました"]]);
    expect(host.textContent).not.toContain("Claude が読みました");
  });

  it("実行を読めない会話でも、質問と承認の件数を上の帯に足して出し、失敗は数えない。フロントから返信できない会話には出さない（#951）", async () => {
    const session = sessionRow({ state: { kind: "asking", at: new Date().toISOString() } });
    const { host } = await openWaiting(worldOf({ main: chunks([human(1)], 1), session }), ["question", "browser", "failure"]);
    expect(answerLink(host)?.textContent).toBe("回答待ち 2");
    expect(dockLines(host)).toEqual([]);
    // 枠の一覧をまだ読めていなくても、会話の状態から出す
    const early = await open(worldOf({ main: chunks([human(1)], 1), session }));
    expect(answerLink(early.host)?.getAttribute("href")).toBe("/approvals");
    const refused = await openWaiting(worldOf({ main: chunks([human(1)], 1), session, machine: machineRow({ dev_container_input: false }) }), ["question"]);
    expect(answerLink(refused.host)).toBeNull();
  });

  it("入力欄の上の行は同時に 1 つだけで、送信の失敗・書いている間の知らせ・動いていることの順に出す。送信中の文は会話の末尾の行に出す（#951・#1044）", async () => {
    const state = { kind: "working", at: new Date().toISOString() };
    const world = worldOf({ main: chunks([human(1)], 1000), session: sessionRow({ state }), inputs: [inputOf(1, "failed"), inputOf(2, "pending")] });
    const { host } = await openWaiting(world, ["permission"]);
    expect(dockLines(host)).toEqual(["sent"]);
    expect(host.querySelector(".nd-dock-line summary")?.textContent).toContain("文 1");
    typeInto(textarea(host), "!続けて");
    expect(dockLines(host)).toEqual(["sent"]);
    world.inputs = [inputOf(2, "pending")];
    await advance(2000);
    expect(dockLines(host)).toEqual(["not-approval"]);
    expect(host.querySelector('[data-part="not-approval"] a')?.getAttribute("href")).toBe("/approvals?item=permission%3A1");
    typeInto(textarea(host), "");
    expect(dockLines(host)).toEqual(["thinking"]);
    expect(rows(host)).toEqual([["文 2", "送信中"]]);
    world.inputs = [];
    await advance(2000);
    expect(host.querySelector(".nd-sent-messages")).toBeNull();
    expect(rows(host)).toEqual([]);
  });

  const keydown = (host: HTMLElement, init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
    act(() => void textarea(host)!.dispatchEvent(event));
    return event;
  };

  it("PC では Enter で送り、Shift+Enter では送らずに改行を入れさせる（#1164）", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000) });
    const { host } = await openWith(world);
    typeInto(textarea(host), "1 行目");
    expect(keydown(host, { shiftKey: true }).defaultPrevented).toBe(false);
    expect(textarea(host)?.value).toBe("1 行目");
    expect(keydown(host, {}).defaultPrevented).toBe(true);
    expect(textarea(host)?.value).toBe("");
    await press(host, "送る");
    expect(world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toMatchObject([{ answers: ["1 行目"] }]);
  });

  it("タッチの端末では、Enter で送らずに改行を入れさせ、キーボードの Enter を「改行」と出す。送るのはボタンだけ（#1164）", async () => {
    // jsdom は matchMedia を持たないので、タッチの端末の条件に当たるものを置く
    const matchMedia = (query: string) => ({ matches: query === "(pointer: coarse) and (hover: none)", media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
    Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true, writable: true });
    try {
      const world = worldOf({ main: chunks([human(1)], 1000) });
      const { host } = await openWith(world);
      expect(textarea(host)?.getAttribute("enterkeyhint")).toBe("enter");
      typeInto(textarea(host), "1 行目");
      expect(keydown(host, {}).defaultPrevented).toBe(false);
      expect(textarea(host)?.value).toBe("1 行目");
      // 空の欄で Enter を押しても、送るときの案内を出さない
      typeInto(textarea(host), "");
      keydown(host, {});
      expect(host.querySelector('.nd-composer [role="alert"]')).toBeNull();
      typeInto(textarea(host), "1 行目\n2 行目");
      await press(host, "送る");
      expect(world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item)).toMatchObject([{ answers: ["1 行目\n2 行目"] }]);
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });

  it("空の案内は、約 4 秒で消え、文を書き始めるとすぐに消える。読み上げに伝えるのは 1 か所だけ（#771）", async () => {
    const { host } = await openWith(worldOf({ main: chunks([human(1)], 1000) }));
    const alerts = () => [...host.querySelectorAll('.nd-composer [role="alert"]')].map((p) => p.textContent);
    enter(host);
    expect(alerts()).toEqual(["メッセージを入力してください"]);
    // 欄の説明にも入れると、欄に移ったときにもう一度読まれる
    expect(textarea(host)?.hasAttribute("aria-describedby")).toBe(false);
    await advance(3_500);
    expect(alerts()).toHaveLength(1);
    await advance(1_000);
    expect(alerts()).toEqual([]);
    expect(textarea(host)?.getAttribute("aria-invalid")).toBe("false");
    enter(host);
    expect(alerts()).toHaveLength(1);
    typeInto(textarea(host), "あ");
    expect(alerts()).toEqual([]);
  });

  it("空の文と長すぎる文は送らずに文言を出し、つながらない間とレーンの会話では送れない", async () => {
    const world = worldOf({ main: chunks([human(1)], 1000) });
    const { host } = await openWith(world);
    expect(buttonNamed(host, "送る")?.disabled).toBe(true);
    enter(host);
    expect(host.textContent).toContain("メッセージを入力してください");
    typeInto(textarea(host), "あ".repeat(4_001));
    await press(host, "送る");
    expect(host.textContent).toContain("メッセージが長すぎます");
    expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(false);
    // 「長すぎる」は、時間がたっても、まだ長ければ直しても残る。上限に収まると消える
    await advance(60_000);
    typeInto(textarea(host), "あ".repeat(4_002));
    expect(host.textContent).toContain("メッセージが長すぎます");
    typeInto(textarea(host), "あ".repeat(4_000));
    expect(host.textContent).not.toContain("メッセージが長すぎます");
    unmountAll();
    const run = await openWith(worldOf({ main: chunks([human(1)], 1000), session: sessionRow({ role: "conductor" }) }));
    expect(textarea(run.host)).toBeNull();
  });
});

describe("useTranscript", () => {
  it("Worker が無い環境（jsdom）ではフロントの側で動き、単位が出る", async () => {
    const probe: Probe = { current: null };
    const { host } = render(<Harness probe={probe} sessionKey="a" />);
    await act(async () => {
      await probe.current!.append([body(human(1), 1)]);
    });
    expect(host.querySelector("p")?.getAttribute("data-units")).toBe("1");
  });

  it("sessionKey が変わると前の単位が消える", async () => {
    const probe: Probe = { current: null };
    const view = render(<Harness probe={probe} sessionKey="a" />);
    await act(async () => {
      await probe.current!.append([body(human(1), 1)]);
    });
    view.rerender(<Harness probe={probe} sessionKey="b" />);
    expect(view.host.querySelector("p")?.getAttribute("data-units")).toBe("0");
  });

  it("偽の Worker が error を出すと作り直し、2 回目でフロントの側へ移る", async () => {
    const made: WorkerLike[] = [];
    const createWorker = (): WorkerLike => {
      const worker: WorkerLike = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null };
      made.push(worker);
      return worker;
    };
    const probe: Probe = { current: null };
    const { host } = render(<Harness probe={probe} sessionKey="a" createWorker={createWorker} />);
    // Worker を使う最初の要求（返事を待つ）
    let first: Promise<unknown> = Promise.resolve();
    act(() => {
      first = probe.current!.append([body(human(1), 1)]);
    });
    expect(made).toHaveLength(1);
    await act(async () => {
      made[0]!.onerror?.(new Event("error"));
      await first;
    });
    // 1 回目の crash: 作り直し、epoch が進み、読み直している間は failed
    expect(made).toHaveLength(2);
    expect(made[0]!.terminate).toHaveBeenCalled();
    expect(host.querySelector("p")?.getAttribute("data-epoch")).toBe("1");
    expect(host.querySelector("p")?.getAttribute("data-failed")).toBe("true");
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      second = probe.current!.append([body(human(1), 1)]);
    });
    await act(async () => {
      made[1]!.onerror?.(new Event("error"));
      await second;
    });
    // 2 回目: もう Worker を作らず、フロントの側で動かす
    expect(made).toHaveLength(2);
    await act(async () => {
      await probe.current!.append([body(human(1), 1)]);
    });
    expect(host.querySelector("p")?.getAttribute("data-units")).toBe("1");
    expect(host.querySelector("p")?.getAttribute("data-failed")).toBe("false");
  });
});

describe("R17: セッションのキュー（#625）", () => {
  const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
  const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e402";
  const queueRow = (session_id: string, name: string, result: string) => ({
    machine_id: MACHINE,
    session_id,
    queue: { status_version: "1", state: "running", concurrency: 2, running: null, items: [{ kind: "issue", repo: "acme-app", name, result, reason: null, title: null, position: null, waits: null }], runs: [] },
    received_at: "2026-01-02T00:00:00.000Z",
  });

  it("「⋯」の「ターミナルに接続」は、フロントが作ったセッションでは、リポジトリの作業フォルダーでシェルを開くコマンドを出す（#1518・#3407）", async () => {
    const { host } = await openSession([], "/", { container: "running", kind: "waiting" });
    click(buttonNamed(host, "⋯"));
    click(buttonNamed(host, "ターミナルに接続"));
    expect(host.querySelector("dialog pre")?.textContent).toBe(`docker exec -it -e TERM=xterm-256color -w /work/acme-app nd-${SES} bash`);
  });

  it("フロントから始めたセッションの見出しの名前は、押すとその場で欄になる。削除の途中は押せる所にならない（#1197）", async () => {
    const { host } = await openSession([], "/", { container: "running", kind: "waiting" });
    click(host.querySelector('h1 [data-part="head-name"]'));
    expect(host.querySelector<HTMLInputElement>('.nd-local-head h1 input[data-part="rename"]')?.value).toBe("acme-organizer");
    unmountAll();
    const deleting = await openSession([], "/", { container: "deleting", kind: "waiting" });
    expect(deleting.host.querySelector("h1 button")).toBeNull();
    expect(deleting.host.querySelector('[data-part="rename"]')).toBeNull();
  });

  async function openSession(rows: readonly Row[], at = "/", state: { container: string; kind: string; at?: string; resumed_at?: string } | null = null, machine: Row = {}) {
    const world = worldOf({ machine: machineRow(machine), session: sessionRow({ container_id: SES, session_id: "session", place: { name: "acme-app" }, ...(state === null ? {} : { state: { kind: state.kind, at: state.at ?? "2026-01-02T00:00:00.000Z" } }) }) });
    const containers = state === null ? [] : [{ machine_id: MACHINE, session_id: SES, project_id: "prj_1", repository: "acme/acme-app", branch: null, name: null, state: state.container, step: null, problem: null, unsaved: null, consultation: null, updated_at: "2026-01-02T00:00:00.000Z", ...(state.resumed_at === undefined ? {} : { resumed_at: state.resumed_at }) }];
    const base = clientOf(world);
    // 再開の指示が届いたら解ける。書き込みはロックの名前を crypto.subtle で作り、偽の時計の外で進むので、時計を進めずにこれを待つ
    let resumeArrived!: () => void;
    const resumed = new Promise<void>((resolve) => (resumeArrived = resolve));
    const client = {
      call: async (name: string, items: readonly Row[]) => {
        // 再開で渡すものの読み出しと、再開の指示（#1135）
        const resumeItems: Record<string, Row[]> = { session_secrets: [], session_clouds: [{ cloud: "aws", delivery: "always" }] };
        if (name === "session_secrets.list" || name === "session_clouds.list") return reply({ ok: true, items: resumeItems[name.split(".")[0]!]!, next_cursor: null });
        if (name === "session_containers.resume") {
          world.calls.push({ name, item: items[0]! });
          resumeArrived();
          return reply({ ok: true, item: {} });
        }
        if (name !== "session_queues.list") return base.call(name as never, items as never);
        world.calls.push({ name, item: items[0]! });
        return reply({ ok: true, items: rows, next_cursor: null });
      },
    } as unknown as RouteClient<"R17">;
    const view = render(
      <SessionFeedContext value={{ ...NO_FEED, containers: containers as never }}>
        <LocalSession client={client} io={io()} frame={FRAME} machineId={MACHINE} containerId={SES} sessionId="session" />
      </SessionFeedContext>,
      {},
      at,
    );
    await advance(0);
    await advance(0);
    return { ...view, world, resumed };
  }

  // ファイルを開ける会話（自分のマシンの、フロントから始めたセッション）でも、「エディター」のボタンは置かない（#3465）
  describe.each([
    ["1024 px 以上", ["(min-width: 640px)", "(min-width: 1024px)"]],
    ["640〜1023 px", ["(min-width: 640px)", "(max-width: 1023px)"]],
    ["640 px 未満", ["(max-width: 639px)", "(max-width: 1023px)"]],
  ])("%s の見出しのボタン", (_width, matching) => {
    beforeEach(() => {
      const matchMedia = (query: string) => ({ matches: matching.includes(query), media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
      Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true, writable: true });
    });
    afterEach(() => void Reflect.deleteProperty(window, "matchMedia"));

    it.each([
      ["running", ["acme-organizer の操作", "進捗"]],
      ["stopped", ["再開", "acme-organizer の操作", "進捗"]],
      ["paused", ["再開", "acme-organizer の操作", "進捗"]],
    ])("%s のセッションでは、「再開」（止まっているときだけ）・「⋯」・パネルを開くボタンだけを、この順に並べる", async (container, names) => {
      const { host } = await openSession([], "/", { container, kind: "waiting" }, { containers: "ready" });
      const buttons = [...host.querySelectorAll(".nd-local-actions button")].filter((button) => button.closest(".nd-menu-panel") === null);
      expect(buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(names);
    });
  });

  // 停止中の案内の横の「再開」（#1135）。開いた直後にフロントへ入ることは e2e（session-control.spec.ts）で確かめる
  const composerResume = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('.nd-composer [data-part="composer-resume"] [data-control="resume"]');
  const headResume = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('.nd-local-head [data-control="resume"]');
  const blockOf = (scope: Element | null) => scope?.querySelector('[data-part="control-block"]')?.textContent ?? null;

  it.each([
    ["入力欄の場所", composerResume],
    ["見出し", headResume],
  ])("停止中の会話では、%sの「再開」から再開を指示する。選ぶものが無ければ確かめを出さない（#1135・#1539）", async (_name, pick) => {
    const { host, world, resumed } = await openSession([], "/", { container: "stopped", kind: "waiting" }, { containers: "ready" });
    expect(host.querySelector('.nd-composer [data-part="composer-resume"]')?.textContent).toContain("停止中です。送ると再開して渡します");
    expect([pick(host)?.disabled, blockOf(host)]).toEqual([false, null]);
    await act(async () => click(pick(host)));
    await advance(0);
    expect(document.querySelector("dialog")).toBeNull();
    await act(async () => await resumed);
    expect(world.calls.filter((c) => c.name === "session_containers.resume").map((c) => c.item)).toEqual([{ machine_id: MACHINE, session_id: SES, clouds: ["aws"] }]);
  });

  it("消えたセッションと、削除しているセッションには、入力欄を出さない（#3634）", async () => {
    for (const container of ["deleting", "moved"]) {
      const { host } = await openSession([], "/", { container, kind: "waiting" }, { containers: "ready" });
      expect(host.querySelector(".nd-composer textarea")).toBeNull();
      unmountAll();
    }
  });

  it("再開できないときは、入力欄の場所の「再開」も押せず、見出しと同じ理由を出す（#1135）", async () => {
    const { host } = await openSession([], "/", { container: "stopped", kind: "waiting" }, { state: "offline", containers: "ready" });
    expect([composerResume(host)?.disabled, headResume(host)?.disabled]).toEqual([true, true]);
    expect(blockOf(host.querySelector('[data-part="composer-resume"]'))).toBe("オフライン");
    expect(blockOf(host.querySelector('[data-part="composer-resume"]'))).toBe(blockOf(host.querySelector(".nd-local-head")));
  });

  it("動いている会話には、入力欄の場所に「再開」を出さない（#1135）", async () => {
    const { host } = await openSession([], "/", { container: "running", kind: "waiting", at: new Date().toISOString() });
    expect(host.querySelector('[data-part="composer-resume"]')).toBeNull();
  });

  it("実行の詳細を開いている間は、開いた実行を添えて読み、nd ランタイムにその 1 件の工程ごとの経過を頼む（#1371）", async () => {
    const { world } = await openSession([queueRow(SES, "#1", "running")], "/?panel=run&repo=acme-app&issue=40");
    expect(world.calls.filter((c) => c.name === "session_queues.list").map((c) => c.item)).toContainEqual({ machine_id: MACHINE, session_id: SES, run: { repo: "acme-app", issue: 40 } });
  });

  it("自分のセッションのキューだけを読み、ほかのセッションのキューを混ぜずに帯へ出す", async () => {
    const { host, world } = await openSession([queueRow(OTHER, "#2", "stuck"), queueRow(SES, "#1", "running")]);
    expect(world.calls.filter((c) => c.name === "session_queues.list").map((c) => c.item)).toContainEqual({ machine_id: MACHINE, session_id: SES });
    const band = host.querySelector('[data-part="queue-band"]')?.textContent ?? "";
    expect(band).toContain("実行中 1");
    expect(band).not.toContain("失敗");
  });

  it("パネルを開くと、キューの中身を出す", async () => {
    const { host } = await openSession([queueRow(SES, "#1", "running")], "/?panel=queue");
    expect(host.querySelector('[data-panel="queue"] [data-entry="acme-app/#1"]')).not.toBeNull();
  });

  // 見出しと枠の一覧が使うコンテナの行。会話だけが終わったときと、コンテナが止まったときを分ける
  it.each([
    ["stopped", "waiting", "中断 1", "paused"],
    ["resuming", "waiting", "中断 1", "paused"],
    ["stopping", "waiting", "実行中 1", "running"],
    ["running", "ended", "実行中 1", "running"],
  ])("コンテナが %s・会話が %s なら、最後に実行中と届いたキューを、帯とパネルで「%s」と出す（#900）", async (container, kind, count, group) => {
    const { host } = await openSession([queueRow(SES, "#1", "running")], "/?panel=queue", { container, kind });
    expect(host.querySelector('[data-part="queue-band"]')?.textContent).toContain(count);
    expect(host.querySelector('[data-panel="queue"] [data-entry="acme-app/#1"]')?.getAttribute("data-group")).toBe(group);
  });

  it.each([
    ["再開の前に届いた値", "2026-01-02T00:00:01.000Z", "中断 1", "paused", false],
    ["再開の後に届いた値", "2026-01-01T23:59:59.000Z", "実行中 1", "running", true],
  ])("再開して動いているセッションで、キューが%sなら（再開は %s）「%s」と出し、裏の作業もそれに合わせる（#932）", async (_name, resumed_at, count, group, background) => {
    const { host } = await openSession([queueRow(SES, "#1", "running")], "/?panel=queue", { container: "running", kind: "waiting", at: new Date().toISOString(), resumed_at });
    expect(host.querySelector('[data-part="queue-band"]')?.textContent).toContain(count);
    expect(host.querySelector('[data-panel="queue"] [data-entry="acme-app/#1"]')?.getAttribute("data-group")).toBe(group);
    expect(host.textContent?.includes("裏で作業中")).toBe(background);
  });

  it("キューの無いセッションでは、帯に件数の代わりに無いことを出し、パネルで始め方を案内する", async () => {
    const { host } = await openSession([], "/?panel=queue");
    expect(host.querySelector('[data-part="queue-band"]')?.textContent).toContain("実行はありません");
    expect(host.querySelector('[data-part="queue-empty"]')).not.toBeNull();
  });

  // ここから下は、パネルが会話を覆う幅（640 px 未満）の形。パネルの配置の形は e2e（side-panel・composer-room）が見る
  const toggleOf = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-part="panel-toggle"]')!;
  const panelIn = (host: HTMLElement) => host.querySelector<HTMLElement>(".nd-panel");
  const kindOf = (host: HTMLElement) => panelIn(host)?.getAttribute("data-panel") ?? null;
  const pressFrom = async (opener: HTMLElement) => {
    opener.focus();
    await act(async () => opener.click());
  };
  const close = (host: HTMLElement) => act(async () => buttonNamed(panelIn(host)!, "閉じる")!.click());

  it("実行が動いていても進捗のパネルを初めからは開かず、帯を押すと開く。閉じても、閉じたことを覚えない", async () => {
    const { host } = await openSession([queueRow(SES, "#1", "running")]);
    expect(kindOf(host)).toBeNull();
    await pressFrom(host.querySelector<HTMLElement>('[data-part="queue-band"] a')!);
    expect(kindOf(host)).toBe("queue");
    await close(host);
    expect(kindOf(host)).toBeNull();
    expect(window.localStorage.getItem(PROGRESS_CLOSED_KEY)).toBeNull();
  });

  it.each([
    ["見出しのボタン", '[data-part="panel-toggle"]'],
    ["進捗の帯", '[data-part="queue-band"] a'],
  ])("%sから開くと、フォーカスがパネルへ移り、閉じると開いた所へ戻る（#955）", async (_name, selector) => {
    const { host } = await openSession([queueRow(SES, "#1", "running")]);
    const opener = host.querySelector<HTMLElement>(selector)!;
    await pressFrom(opener);
    expect(document.activeElement).toBe(panelIn(host));
    await act(async () => {
      const button = buttonNamed(panelIn(host)!, "閉じる")!;
      button.focus();
      button.click();
    });
    expect(kindOf(host)).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("資料を閉じると、進捗に替わらずに閉じ、見出しのボタンで同じ資料を開く。ほかの会話では進捗を開く（#955）", async () => {
    const rows = [queueRow(SES, "#1", "running")];
    const { host } = await openSession(rows, "/?panel=question&id=apr_1&tab=evidence");
    await close(host);
    expect(kindOf(host)).toBeNull();
    await pressFrom(toggleOf(host));
    expect(kindOf(host)).toBe("question");
    const other = (await openSession(rows)).host;
    await pressFrom(toggleOf(other));
    expect(kindOf(other)).toBe("queue");
  });

  it("進捗の帯の無い開発コンテナの会話にも、同じボタンを出す（#955）", async () => {
    const { host } = await open(worldOf());
    expect(host.querySelector('[data-part="queue-band"]')).toBeNull();
    await pressFrom(toggleOf(host));
    expect(kindOf(host)).toBe("queue");
  });

  it("フロントから始めたセッションのコンテナでなければ、キューを読まない", async () => {
    const world = worldOf();
    const { host } = await open(world);
    expect(world.calls.some((c) => c.name === "session_queues.list")).toBe(false);
    expect(host.querySelector('[data-part="queue-band"]')).toBeNull();
  });
});

// 版を切り替えた後に、読んでいた位置を指紋で探す（#760）。応答の続きで変わる値が混ざると、位置を見失う
it("応答に続きが足されて最後の時刻と token の数が変わっても、単位の指紋は変わらない", () => {
  const text = "長い文です。".repeat(100);
  const unit = { kind: "assistant", key: "1", at: "2026-01-02T00:00:00.000Z", lastAt: "2026-01-02T00:00:00.000Z", model: null, outputTokens: 10, blocks: [{ type: "text", text }], source: { lines: [1] } } as const;
  const grown = { ...unit, key: "2", lastAt: "2026-01-02T00:00:09.000Z", outputTokens: 900, blocks: [...unit.blocks, { type: "text", text: "続き" }], source: { lines: [1, 2] } } as const;
  expect(markOf(grown)).toBe(markOf(unit));
  expect(markOf({ ...unit, blocks: [{ type: "text", text: `別の${text}` }] })).not.toBe(markOf(unit));
});

// LocalSession を分ける前の振る舞い（現状固定。#2848）。横のパネル・つながった会話・読み出しの失敗の、ほかのテストが通らない分岐を固定する
describe("LocalSession の現状固定（#2848）", () => {
  const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
  const PATH = `/m/${MACHINE}/c/${SES}/sessions/session`;
  const fresh = () => new Date().toISOString();
  const containerRow = (over: Row = {}): Row => ({ machine_id: MACHINE, session_id: SES, project_id: "prj_1", repository: "acme/acme-app", branch: null, name: null, state: "running", step: null, problem: null, unsaved: null, consultation: null, updated_at: "2026-01-02T00:00:00.000Z", ...over });
  const talkRow = (over: Row = {}): Row => sessionRow({ container_id: SES, session_id: "session", place: { name: "acme-app" }, state: { kind: "waiting", at: fresh() }, ...over });
  const queued = (result: string): Row => ({
    machine_id: MACHINE,
    session_id: SES,
    queue: { status_version: "1", state: "running", concurrency: 2, running: null, items: [{ kind: "issue", repo: "acme-app", name: "#1", result, reason: null, title: null, position: null, waits: null }], runs: [] },
    received_at: "2026-01-02T00:00:00.000Z",
  });
  const none = async () => ({ ok: true, items: [], next_cursor: null });

  type Show = { world?: Partial<World>; feed?: Row; flags?: readonly string[]; at?: string; docks?: Partial<DockPlaces> | null; queue?: readonly Row[]; talk?: TalkRequest | null; online?: boolean };
  type Dock = NonNullable<ContextType<typeof DockPanelsContext>>;
  const calls = { offer: vi.fn(), close: vi.fn(), leave: vi.fn(), reopen: vi.fn(), drop: vi.fn(), togglePin: vi.fn(), restore: vi.fn() };
  function Docked({ docks, children }: { docks: Partial<DockPlaces> | null; children: ReactNode }) {
    const hosts = usePanelHosts();
    const value: Dock | null = docks === null ? null : { places: { ...NO_PLACES, ...docks }, hosts, ...calls };
    return (
      <DockPanelsContext value={value}>
        {children}
        <HostSlot host={hosts.dock("progress")} />
      </DockPanelsContext>
    );
  }

  let where = { pathname: "", search: "" };
  function Where() {
    const { pathname, search } = useLocation();
    where = { pathname, search };
    return null;
  }

  async function show({ world: over = {}, feed = {}, flags = [], at = PATH, docks = null, queue = [], talk = null, online = true }: Show = {}) {
    for (const call of Object.values(calls)) call.mockClear();
    const world = worldOf({ session: talkRow(), replies: { "session_queues.list": async () => ({ ok: true, items: queue, next_cursor: null }), "github_requests.list": none, "session_messages.list": none, "session_setting_plans.list": none }, ...over });
    const view = render(
      <FeatureFlagsContext value={new Map(flags.map((flag) => [flag, true]))}>
        <SessionFeedContext value={{ ...NO_FEED, containers: [containerRow()], ...feed } as never}>
          <TalkRequestContext value={[talk, () => {}]}>
            <Docked docks={docks}>
              <LocalSession client={online ? clientOf(world) : OFFLINE} io={io(online)} frame={FRAME} machineId={MACHINE} containerId={SES} sessionId="session" />
              <Where />
            </Docked>
          </TalkRequestContext>
        </SessionFeedContext>
      </FeatureFlagsContext>,
      {},
      at,
    );
    await advance(0);
    await advance(0);
    return { ...view, world };
  }
  const place = (search: string, pathname = PATH) => ({ pathname, search, state: null, key: "k" });

  it("見出しに、見えるプロジェクトの名前を、その設定へのリンクで出す。見えないプロジェクトは名前も ID も出さない（#2319）", async () => {
    const project = (project_id: string, name: string) => ({ project_id, team_id: "team_1", name });
    const { host } = await show({ feed: { projects: [project("prj_1", "acme-web"), project("prj_2", "acme-api")] } });
    const link = host.querySelector('.nd-local-head [data-part="project"]');
    expect([link?.textContent, link?.getAttribute("href")]).toEqual(["acme-web", "/p/prj_1/settings"]);
    unmountAll();
    const hidden = await show({ feed: { projects: [project("prj_2", "acme-api")] } });
    expect(hidden.host.querySelector('.nd-local-head [data-part="project"]')).toBeNull();
    expect(hidden.host.querySelector(".nd-local-head")!.textContent).not.toContain("prj_1");
  });

  it("パネルの配置では、この会話を指す進捗だけを描き、会話を覆わず、動いている実行があれば進捗を開くよう頼む", async () => {
    const { host } = await show({ docks: { progress: place("?panel=queue") }, queue: [queued("running")], at: `${PATH}?panel=queue` });
    expect(host.querySelectorAll('[data-panel="queue"]')).toHaveLength(1);
    expect(host.querySelector('[data-panel="queue"] [data-entry="acme-app/#1"]')).not.toBeNull();
    expect(host.querySelector(".nd-local-session")?.getAttribute("data-paneled")).toBe("false");
    expect(calls.offer).toHaveBeenCalledWith(PATH);
    unmountAll();
    const other = await show({ docks: { progress: place("?panel=queue", `/m/${MACHINE}/c/${SES}/sessions/another`) }, queue: [queued("done")] });
    expect(other.host.querySelector('[data-panel="queue"]')).toBeNull();
    expect(calls.offer).not.toHaveBeenCalled();
  });

  it("パネルの配置で見つからない会話を開くと、その会話のパネルを閉じるよう頼む", async () => {
    const { host } = await show({ world: { session: null }, docks: {} });
    expect(host.querySelector(".nd-local-session")).toBeNull();
    expect(calls.leave).toHaveBeenCalledWith(PATH, null);
  });

  it("開発のセッションの会話にも、AI が出した設定の案のカードを出す（#3673）", async () => {
    const change = { kind: "repository_add", project_id: "prj_1", github_repo: "acme/docs" };
    const plan = { plan_id: "spl_1", machine_id: MACHINE, session_id: SES, direct: false, created_at: "2026-01-02T00:00:00.000Z", expires_at: "2099-01-01T00:00:00.000Z", changes: [{ change, before: {}, names: { team: null, project: "acme-web", machine: null }, state: "open" }] };
    const replies = { "session_queues.list": none, "github_requests.list": none, "session_messages.list": none, "setting_plans.list": async () => ({ ok: true, items: [plan], next_cursor: null }) };
    const { host } = await show({ world: { replies } });
    expect(text(host.querySelector('[data-part="setting-plans"]') as HTMLElement)).toContain("プロジェクト「acme-web」にリポジトリ acme/docs を追加");
  });

  it("シナリオのパネルは、フィーチャートグルが On のミッションの会話だけに出す。作業中は始められない理由を出す", async () => {
    const mission = { containers: [containerRow({ consultation: { mission: true } })] };
    const off = await show({ feed: mission, at: `${PATH}?panel=scenarios` });
    expect(off.host.querySelector('[data-panel="scenarios"]')).toBeNull();
    unmountAll();
    const on = await show({ feed: mission, flags: ["mission_scenarios"], at: `${PATH}?panel=scenarios`, world: { session: talkRow({ state: { kind: "working", at: fresh() } }) } });
    const panel = on.host.querySelector('[data-panel="scenarios"]')!;
    expect(panel).not.toBeNull();
    expect(text(panel as HTMLElement)).toContain(createI18n("ja", "UTC", () => 0).t("screens.mission.blocked.working"));
  });

  it("手元の Chrome への接続は、フィーチャートグル local_browser が On のときだけ読む", async () => {
    const connections = (world: World) => world.calls.filter(({ name }) => /^(browser_connections|local_browsers)\./.test(name));
    const replies = { "session_queues.list": none, "github_requests.list": none, "session_messages.list": none, "session_setting_plans.list": none, "browser_connections.list": none, "local_browsers.list": none };
    const on = await show({ flags: ["local_browser"], world: { replies } });
    vi.useRealTimers();
    // カードと帯は、On のときだけ読み込む
    await vi.waitFor(() => expect(connections(on.world)).not.toEqual([]), { timeout: 20_000 });
    unmountAll();
    vi.useFakeTimers();
    const off = await show({ world: { replies } });
    await advance(15_000);
    expect(connections(off.world)).toEqual([]);
    expect(off.host.querySelector('[data-part="browser-card"], [data-part="browser-bar"]')).toBeNull();
  });

  it("受け入れテストの詳細は、フィーチャートグルが Off の間は出さない", async () => {
    const { host } = await show({ at: `${PATH}?panel=test&repo=acme-app&id=1` });
    expect(host.querySelector('[data-panel="test"]')).toBeNull();
  });

  it("進捗のパネルを閉じると、URL から後ろの値を外して会話へ戻る", async () => {
    const { host } = await show({ at: `${PATH}?panel=queue`, queue: [queued("running")] });
    click(buttonNamed(host.querySelector<HTMLElement>('[data-panel="queue"]')!, "閉じる"));
    await advance(0);
    expect(where).toEqual({ pathname: PATH, search: "" });
    expect(host.querySelector('[data-panel="queue"]')).toBeNull();
  });

  it("同じセッションで別の会話が動いていれば、終わった会話では再開を勧めず、動いている会話への行き先を出す", async () => {
    const ended = talkRow({ state: { kind: "ended", at: "2026-01-02T00:00:00.000Z" } });
    const next = talkRow({ session_id: "next", started_at: "2026-01-02T01:00:00.000Z", last_chunk_at: "2026-01-02T01:00:00.000Z" });
    const listed = (row: Row) => ({ row, earlier: [], expired: false });
    const { host } = await show({ world: { session: ended }, feed: { kind: "ready", rows: [listed(ended), listed(next)] } });
    expect(host.querySelector(`.nd-composer a[href="/m/${MACHINE}/c/${SES}/sessions/next"]`)).not.toBeNull();
    expect(host.querySelector('[data-part="composer-resume"] [data-control="resume"]')).toBeNull();
  });

  it("前の会話が期限で消えていれば、流れの先頭にそのことを 1 行出す", async () => {
    const row = talkRow({ continues: "gone" });
    const { host } = await show({ world: { session: row, main: chunks([human(1)], 1) }, feed: { kind: "ready", rows: [{ row, earlier: [], expired: true }] } });
    expect([...host.querySelectorAll(".nd-chat li")].map((li) => li.textContent)[0]).toBe(createI18n("ja", "UTC", () => 0).t("local.session.olderExpired"));
  });

  it("一覧に無い会話を開いている間は、止まった置き場の会話も読むよう頼み、一覧にあれば頼まない", async () => {
    const watchPast = vi.fn(() => () => {});
    await show({ feed: { kind: "ready", watchPast } });
    expect(watchPast).toHaveBeenCalledTimes(1);
    unmountAll();
    watchPast.mockClear();
    await show({ feed: { kind: "ready", watchPast, rows: [{ row: talkRow(), earlier: [], expired: false }] } });
    expect(watchPast).not.toHaveBeenCalled();
    unmountAll();
    // 移した先の会話は、元の PC の会話とつながるまで読む
    await show({ feed: { kind: "ready", watchPast, followsMoves: true, containers: [containerRow({ moved_from: "mch_other" })], rows: [{ row: talkRow(), earlier: [], expired: false }] } });
    expect(watchPast).toHaveBeenCalledTimes(1);
  });

  it("1 度も読めないうちに読み出しが失敗したら、読めないことと読み直すボタンを出す", async () => {
    const { host } = await show({ world: { status: 500 } });
    await advance(10_000);
    expect(host.querySelector(".nd-local-session")).toBeNull();
    expect(buttonNamed(host, createI18n("ja", "UTC", () => 0).t("common.retry"))).toBeDefined();
  });

  it("コンテキストが上限に達した会話では、入力欄の上に上限の案内を出し、会話が終わっていれば出さない", async () => {
    const status = { context: { used_tokens: 200_000, limit: 200_000 } };
    const note = (host: HTMLElement) => host.querySelector('.nd-context-limit');
    const full = await show({ world: { session: talkRow({ status }) } });
    expect(note(full.host)).not.toBeNull();
    unmountAll();
    const over = await show({ world: { session: talkRow({ status, state: { kind: "ended", at: fresh() } }) } });
    expect(note(over.host)).toBeNull();
  });
});

describe("変化の印で読む会話（トグル change_marks が On。#3577）", () => {
  type Numbers = { talk: number; usage: number; inputs: number; row: number };
  // 印を返す API。番号は、テストが中身と一緒に進める
  function markedWorld(over: Partial<World> = {}) {
    const numbers: Numbers = { talk: 1, usage: 1, inputs: 1, row: 1 };
    const state = { isBroken: false, isSpilled: false };
    const mark = (item: Row) => {
      const container_ids = (item["container_ids"] ?? []) as string[];
      if (state.isBroken) return { ok: false, status: 503 };
      const { talk, usage, inputs, row } = numbers;
      return {
        ok: true,
        item: {
          machine_id: MACHINE, state: "marked", last_heartbeat_at: new Date().toISOString(), numbers: { machines: 1, containers: 1, status: 1, queues: 1, approvals: 1 }, next_triage_due_at: null,
          conversations: [{ container_id: "dev-0", number: row }], sessions: state.isSpilled ? [] : container_ids.map((container_id) => ({ container_id, numbers: { talk, usage, inputs, cards: 1 } })),
        },
      };
    };
    const world = worldOf({ main: chunks([human(1)], 1), ...over, replies: { "change_marks.get": mark, ...over.replies } });
    return { world, numbers, state };
  }
  function Marked({ world }: { world: World }) {
    const [client] = useState(() => clientOf(world));
    const broken = (reply: ApiReply): ApiReply => (reply.kind === "response" && reply.result.ok && (reply.result.results[0] as { ok: boolean }).ok === false ? { kind: "network", owner: SESSION } : reply);
    const [marks] = useState(() => createChangeMarks({ client: { call: async (name: never, items: never) => broken((await client.call(name, items)) as ApiReply) } as never, clock: { epochMs: () => Date.now() }, online: () => true }));
    const [feed] = useState(() => ({ ...NO_FEED, kind: "ready" as const, machines: [machineRow()] as never }));
    return (
      <ChangeMarksContext value={marks}>
        <ChangeMarksReader isOn online />
        <SessionFeedContext value={feed}>
          <LocalSession client={client} io={io()} frame={FRAME} machineId={MACHINE} containerId="dev-0" sessionId="organizer-1" />
        </SessionFeedContext>
      </ChangeMarksContext>
    );
  }
  const TALK = ["local_messages.list", "local_sessions.list", "local_inputs.list", "machines.list"];
  const talkReads = (world: World) => world.calls.filter(({ name }) => TALK.includes(name)).map(({ name }) => name);
  // 開いた直後の読み直しが落ち着くまで進める
  async function openMarked(world: World) {
    const view = render(<Marked world={world} />);
    await advance(0);
    for (let at = 0; at < 40; at += 1) await advance(1000);
    world.calls.length = 0;
    return view;
  }
  const seconds = async (count: number) => {
    for (let at = 0; at < count; at += 1) await advance(1000);
  };

  it("番号が進まない間は、2 秒ごとに印だけを読む", async () => {
    const { world } = markedWorld();
    await openMarked(world);
    await seconds(60);
    expect(talkReads(world)).toEqual([]);
    expect(world.calls.filter(({ name }) => name === "change_marks.get")).toHaveLength(30);
  });

  it("新しい文は、届いてから 2 秒以内に、印と本文の 2 往復で出る", async () => {
    const { world, numbers } = markedWorld();
    const { host } = await openMarked(world);
    world.main.push(...chunks([human(2)], 2, world.main[0]!.length));
    numbers.talk += 1;
    await seconds(2);
    expect(text(host)).toContain("発言 2");
    expect(world.calls.map(({ name }) => name)).toEqual(["change_marks.get", "local_messages.list"]);
    // 強整合で読むので、番号が止まってももう 1 回は読まない
    await seconds(10);
    expect(talkReads(world)).toEqual(["local_messages.list"]);
  });

  it("会話の状態か質問が変わったら、すぐ会話の行だけを読む", async () => {
    const { world, numbers } = markedWorld();
    await openMarked(world);
    numbers.row += 1;
    await seconds(2);
    expect(talkReads(world)).toEqual(["local_sessions.list"]);
  });

  it("使った量だけが変わり続けても、会話の行は 30 秒に 1 回までで、変わってから 30 秒以内に読む", async () => {
    const { world, numbers } = markedWorld();
    await openMarked(world);
    const reads: number[] = [];
    const from = Date.now();
    for (let at = 0; at < 120; at += 1) {
      numbers.usage += 1;
      const before = talkReads(world).length;
      await advance(1000);
      if (talkReads(world).length > before) reads.push(Date.now() - from);
    }
    expect(reads.length).toBeLessThanOrEqual(5);
    expect(Math.max(...[...reads, 120_000].map((at, index) => at - (reads[index - 1] ?? 0)))).toBeLessThanOrEqual(30_000);
    expect(new Set(talkReads(world))).toEqual(new Set(["local_sessions.list"]));
  });

  it("送った文の状態が変わったら、送った文だけを読み、番号が止まったらもう 1 回だけ読む", async () => {
    const { world, numbers } = markedWorld();
    await openMarked(world);
    numbers.inputs += 1;
    await seconds(20);
    expect(talkReads(world)).toEqual(["local_inputs.list", "local_inputs.list"]);
  });

  it("印の上限からこぼれて番号が載らない会話も、本文を 2 秒ごとに読み直す。番号が載れば、また印だけを読む（#3792）", async () => {
    const { world, state } = markedWorld();
    const { host } = await openMarked(world);
    const talks = () => talkReads(world).filter((name) => name === "local_messages.list").length;
    state.isSpilled = true;
    await seconds(4);
    world.calls.length = 0;
    world.main.push(...chunks([human(2)], 2, world.main[0]!.length));
    await seconds(2);
    expect(text(host)).toContain("発言 2");
    await seconds(18);
    expect(talks()).toBe(10);
    state.isSpilled = false;
    await seconds(4);
    world.calls.length = 0;
    await seconds(20);
    expect(talks()).toBe(0);
  });

  it("印を読めない状態が続いても、新しい文は 30 秒以内に出る", async () => {
    const { world, state } = markedWorld();
    const { host } = await openMarked(world);
    state.isBroken = true;
    await seconds(10);
    world.main.push(...chunks([human(2)], 2, world.main[0]!.length));
    await seconds(30);
    expect(text(host)).toContain("発言 2");
  });

  it("番号の進まなかった文も、5 分以内に出る", async () => {
    const { world } = markedWorld();
    const { host } = await openMarked(world);
    world.main.push(...chunks([human(2)], 2, world.main[0]!.length));
    await seconds(300);
    expect(text(host)).toContain("発言 2");
  });

  it("読み直しに失敗した文は、番号が進まなくても、次の回に読む", async () => {
    const { world, numbers } = markedWorld();
    const { host } = await openMarked(world);
    world.main.push(...chunks([human(2)], 2, world.main[0]!.length));
    numbers.talk += 1;
    world.replies!["local_messages.list"] = () => ({ ok: false, status: 500 });
    await seconds(4);
    expect(text(host)).not.toContain("発言 2");
    delete world.replies!["local_messages.list"];
    await seconds(2);
    expect(text(host)).toContain("発言 2");
  });

  it("開いたサブエージェントの会話も、本文が届いたときだけ続きを読む", async () => {
    const agents = worldWithAgents(1);
    const { world, numbers } = markedWorld({ main: agents.main, agents: agents.agents, agent: agents.agent });
    const { host } = await openMarked(world);
    click(buttonNamed(host, "サブエージェント: 調べる 0"));
    await advance(0);
    click(threads(host)[0]);
    await seconds(10);
    world.calls.length = 0;
    await seconds(20);
    expect(agentCalls(world, "agent0000")).toEqual([]);
    world.agent["agent0000"]!.push(...chunks([human(200)], 2, world.agent["agent0000"]![0]!.length, "aaaaaaaaaaaaaaa0-0"));
    numbers.talk += 1;
    await seconds(2);
    expect(text(host)).toContain("発言 200");
  });
});
