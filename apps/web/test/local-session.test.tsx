// @vitest-environment jsdom
import { act, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { LocalSession } from "../src/screens/local/local-session.tsx";
import type { WorkerLike } from "../src/transcript/use-transcript.ts";
import { useTranscript, type UseTranscript } from "../src/transcript/use-transcript.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// R17 手元の会話（#399 の受け入れ条件 3・4）。チャンクを返す作り物のクライアントで、末尾から読み、2 秒ごとに足すことを確かめる

type Row = Record<string, unknown>;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const encoder = new TextEncoder();

const reply = (first: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [first] as never }, retryAfter: null, date: null, owner: SESSION });

const io = (online = true): ScreenIo =>
  ({
    online: () => online,
    readTime: async () => null,
    device: null,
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
  container_id: "host",
  place: { kind: "host", name: null },
  place_state: "online",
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
  ...over,
});
const machineRow = (over: Row = {}): Row => ({ machine_id: MACHINE, name: "acme-pc", state: "online", last_heartbeat_at: "2026-01-02T00:00:00.000Z", ...over });

type World = {
  main: Chunk[];
  agent: Record<string, Chunk[]>;
  session: Row | null;
  agents: Row[];
  machine: Row;
  status: number;
  calls: { name: string; item: Row }[];
};

function worldOf(over: Partial<World> = {}): World {
  return { main: [], agent: {}, session: sessionRow(), agents: [], machine: machineRow(), status: 200, calls: [], ...over };
}

// local_messages.list の向きとカーソルの読み方（サーバーと同じ。50 チャンクで切る）
function page(source: readonly Chunk[], item: Row): unknown {
  const direction = item["direction"] ?? "newer";
  const cursor = typeof item["cursor"] === "string" ? Number(item["cursor"]) : null;
  if (direction === "older") {
    const pool = cursor === null ? source : source.filter((c) => c.seq < cursor);
    const items = pool.slice(-50);
    return { ok: true, items, next_cursor: pool.length > 50 ? String(items[0]!.seq) : null };
  }
  const pool = cursor === null ? source : source.filter((c) => c.seq > cursor);
  const items = pool.slice(0, 50);
  return { ok: true, items, next_cursor: pool.length > 50 ? String(items.at(-1)!.seq) : null };
}

function clientOf(world: World) {
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      const item = items[0]!;
      world.calls.push({ name, item });
      if (world.status !== 200 && name === "local_sessions.list") return reply({ ok: false, status: world.status });
      switch (name) {
        case "machines.list":
          return reply({ ok: true, items: [world.machine], next_cursor: null });
        case "local_sessions.list": {
          if (item["session_id"] === undefined) return reply({ ok: true, items: world.session === null ? [] : [world.session], next_cursor: null });
          return reply({ ok: true, items: world.session === null ? [] : [world.session, ...world.agents], next_cursor: null });
        }
        case "local_messages.list": {
          const agent = item["agent_id"];
          return reply(page(typeof agent === "string" ? (world.agent[agent] ?? []) : world.main, item));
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

async function open(world: World, online = true) {
  const view = render(<LocalSession client={clientOf(world)} io={io(online)} machineId={MACHINE} containerId="host" sessionId="organizer-1" />);
  await advance(0);
  await advance(0);
  return view;
}

const text = (host: HTMLElement) => host.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("LocalSession", () => {
  it("末尾のページから開き、見出しに置き場が出る", async () => {
    const world = worldOf({ main: chunks(Array.from({ length: 120 }, (_, i) => human(i)), 1000) });
    const { host } = await open(world);
    expect(text(host)).toContain("acme-organizer");
    expect(text(host)).toContain("acme-pc › ホスト");
    expect(text(host)).toContain("発言 119");
    expect(text(host)).not.toContain("発言 0");
    const firstRead = world.calls.find((c) => c.name === "local_messages.list");
    expect(firstRead?.item).toMatchObject({ direction: "older", machine_id: MACHINE, container_id: "host", session_id: "organizer-1" });
    expect(firstRead?.item["cursor"]).toBeUndefined();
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
    expect(text(missing.host)).toContain("この間の会話は手元に残っていません");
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

  it("conductor の会話では「レーンの会話は読むだけです」が出る", async () => {
    const { host } = await open(worldOf({ main: chunks([human(1)], 1), session: sessionRow({ role: "conductor" }) }));
    expect(text(host)).toContain("レーンの会話は読むだけです");
  });

  it("organizer の会話では「読むだけです」を出さない", async () => {
    const { host } = await open(worldOf({ main: chunks([human(1)], 1) }));
    expect(text(host)).not.toContain("読むだけです");
  });

  it("ハートビートが途絶えたマシンで「つながっていません」の添え書きが出る", async () => {
    const { host } = await open(worldOf({ main: chunks([human(1)], 1), machine: machineRow({ state: "offline" }) }));
    expect(text(host)).toContain("マシンとつながっていません");
    expect(text(host)).toContain("止まったとは限りません");
  });

  it("登録を解除した後（404）は見つからない表示になり、読み出しを止める", async () => {
    const world = worldOf({ status: 404 });
    const { host } = await open(world);
    expect(host.querySelector('[data-state="notFound"]')).not.toBeNull();
    const before = world.calls.length;
    await advance(6000);
    expect(world.calls.length).toBe(before);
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
    const { host } = render(<LocalSession client={client} io={io()} machineId={MACHINE} containerId="host" sessionId="organizer-1" />);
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

  it("会話の行が空のとき「まだ発言がありません」", async () => {
    const { host } = await open(worldOf());
    expect(text(host)).toContain("まだ発言がありません");
  });

  it("末尾の 1 ページから出て、「古い分を読む」で前に足される", async () => {
    const world = worldOf({ main: chunks(Array.from({ length: 80 }, (_, i) => human(i)), 100) });
    const { host } = await open(world);
    expect(text(host)).not.toContain("発言 29");
    click(buttonNamed(host, "古い分を読む"));
    await advance(0);
    await advance(0);
    expect(text(host)).toContain("発言 29");
    const older = world.calls.filter((c) => c.name === "local_messages.list").at(-1);
    expect(older?.item).toMatchObject({ direction: "older", cursor: "130" });
  });

  it("末尾に付いていないときは送らず、「新しい発言 N 件」が出て、押すと消える", async () => {
    const world = worldOf({ main: chunks([human(1)], 1) });
    const { host } = await open(world);
    const flow = host.querySelector("ol");
    expect(flow).not.toBeNull();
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
    expect(text(host)).toContain("サブエージェントの会話は手元に見つかりません");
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

describe("useTranscript", () => {
  it("Worker が無い環境（jsdom）では画面の側で動き、単位が出る", async () => {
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

  it("偽の Worker が error を出すと作り直し、2 回目で画面の側へ移る", async () => {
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
    // 2 回目: もう Worker を作らず、画面の側で動かす
    expect(made).toHaveLength(2);
    await act(async () => {
      await probe.current!.append([body(human(1), 1)]);
    });
    expect(host.querySelector("p")?.getAttribute("data-units")).toBe("1");
    expect(host.querySelector("p")?.getAttribute("data-failed")).toBe("false");
  });
});
