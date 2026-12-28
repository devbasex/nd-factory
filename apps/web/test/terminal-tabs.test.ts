import { createRelayEndpoint, RELAY_KINDS, RELAY_LIMITS, type RelayEndpoint } from "@nd-factory/core/editor-relay";
import { encodeTerminalEvent, encodeTerminalOutput, TERMINAL_LIMITS, type TerminalEvent, type TerminalRequest, terminalRequest } from "@nd-factory/core/terminal-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { forgetSessionFiles, sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import { EDITOR_LINGER_MS } from "../src/screens/local/editor-state.ts";
import { TERMINAL_UNKNOWN_TRIES, TERMINAL_UNKNOWN_WAIT_MS } from "../src/screens/local/terminal-tabs.ts";

// ターミナルのタブの一覧とシェルの状態（docs/nd-factory/terminal-panel.md）。WebSocket と API だけを偽にし、暗号化した通の行き来と中継の持ち方は本物を通す

type Sent = { readonly channel: number; readonly request: TerminalRequest };

/** 中継の 1 本と、その先の nd ランタイム */
class Relay extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static made: Relay[] = [];
  readyState: number = Relay.CONNECTING;
  readonly got: Sent[] = [];
  /** フロントが送った、中身のある通の数 */
  packets = 0;
  readonly ticket: string;
  private readonly runtime: Promise<RelayEndpoint>;
  constructor(_url: string, protocols: string[]) {
    super();
    this.ticket = protocols[1]!;
    Relay.made.push(this);
    const toBrowser = { send: (text: string) => void this.dispatchEvent(new MessageEvent("message", { data: text })) };
    this.runtime = createRelayEndpoint("runtime", toBrowser, (items) => {
      for (const { channel, kind, data } of items) if (kind === RELAY_KINDS.terminal) this.got.push({ channel, request: terminalRequest(data)! });
    });
  }
  link() {
    this.readyState = Relay.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  send(text: string) {
    if (text.startsWith("d")) this.packets += 1;
    void this.runtime.then((endpoint) => endpoint.receive(text));
  }
  /** nd ランタイムから、知らせか出力を送る */
  async reply(channel: number, what: TerminalEvent | string) {
    const data = typeof what === "string" ? encodeTerminalOutput(new TextEncoder().encode(what)) : encodeTerminalEvent(what);
    (await this.runtime).send({ channel, kind: RELAY_KINDS.terminal, data });
  }
  close() {
    this.readyState = Relay.CLOSED;
  }
  drop() {
    this.close();
    this.dispatchEvent(new Event("close"));
  }
}

const OPENED: TerminalEvent = { event: "opened", resumed: false, screen: "$ " };
const RUNNING = { online: true, container: { state: "running" }, machine: { state: "online", paused: false } } as const;
const SIZE = { cols: 80, rows: 24 };
const relayOf = (index: number): Relay => Relay.made.at(index)!;

let sessions = 0;
/** 新しいセッションと、その API。refusals に入れた理由で、開く操作を 1 回ずつ断る */
function session() {
  let editors = 0;
  let shells = 0;
  const refusals: string[] = [];
  const ok = (item: unknown) => ({ kind: "response", status: 200, result: { ok: true, results: [{ ok: true, item }] }, date: null, retryAfter: null });
  const link = () => ({ editor_id: `edt_${++editors}`, relay_url: "wss://relay.example.com/x", ticket: "EXAMPLE" });
  const call = vi.fn(async (name: string, [item]: Record<string, unknown>[]) => {
    if (name === "session_editors.open") return ok(link());
    if (name !== "session_terminals.open") return ok({});
    const reason = refusals.shift();
    if (reason !== undefined) return { kind: "response", status: 200, result: { ok: true, results: [{ ok: false, status: 409, reason }] }, date: null, retryAfter: null };
    return ok({ terminal_id: item!["terminal_id"] ?? `trm_${++shells}`, link: item!["editor_id"] === undefined ? link() : null });
  });
  const place = { machine_id: "mch_1", session_id: `ses_terminals_${++sessions}` };
  const client = { call } as unknown as RouteClient<"R17">;
  const files = sessionFilesOf(place);
  const { terminals } = files;
  terminals.check(RUNNING);
  const shown: string[] = [];
  const view = { reset: (screen: string) => void shown.push(`reset:${screen}`), write: (output: Uint8Array) => void shown.push(new TextDecoder().decode(output)) };
  return {
    files,
    terminals,
    client,
    refusals,
    shown,
    /** 呼んだ操作と、そのターミナルと中継の ID */
    calls: () => call.mock.calls.map(([name, [item]]) => [name, item!["terminal_id"], item!["editor_id"]]),
    start(number = terminals.add()!) {
      terminals.start(number, client, view, SIZE);
      return number;
    },
    statuses: () => terminals.getState().tabs.map(({ status }) => status),
    status: () => terminals.getState().tabs[0]!.status,
  };
}
type Session = ReturnType<typeof session>;

/** 暗号の処理は偽の時計の外で終わるので、望む状態になるまで時計を少しずつ進める */
const until = (check: () => void) => vi.waitFor(check, { interval: 5 });
const arrived = (relay: Relay, op: TerminalRequest["op"], count = 1) => until(() => expect(relay.got.filter(({ request }) => request.op === op)).toHaveLength(count));

/** シェルを 1 つ開き終える */
async function openOne(at: Session) {
  const before = Relay.made.length;
  const number = at.start();
  await until(() => expect(Relay.made.length).toBe(before + 1));
  const relay = relayOf(-1);
  relay.link();
  await arrived(relay, "open");
  const { channel } = relay.got[0]!;
  await relay.reply(channel, OPENED);
  await until(() => expect(at.status().kind).toBe("open"));
  return { number, relay, channel };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  Relay.made = [];
  vi.stubGlobal("WebSocket", Relay);
  // 期限を延ばす時計（poll.ts）が window の口を使う
  vi.stubGlobal("window", globalThis);
});
afterEach(() => {
  forgetSessionFiles();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("シェルを開いて使う", () => {
  it("返った中継につないで開き、打った文字と変わった大きさだけを送り、表示・出力・終わりを受ける", async () => {
    const at = session();
    const { number, relay, channel } = await openOne(at);
    expect(relay.got).toEqual([{ channel, request: { op: "open", terminal_id: "trm_1", ...SIZE } }]);
    at.terminals.input(number, "ls\r");
    at.terminals.resize(number, SIZE);
    at.terminals.resize(number, { cols: 100, rows: 30 });
    await arrived(relay, "resize");
    expect(relay.got.slice(1).map(({ request }) => request)).toEqual([{ op: "input", data: "ls\r" }, { op: "resize", cols: 100, rows: 30 }]);
    await relay.reply(channel, "日本語\r\n");
    await relay.reply(channel, { event: "exit", reason: "exited", code: 3 });
    await until(() => expect(at.status()).toEqual({ kind: "ended", reason: "exited", code: 3 }));
    expect(at.shown).toEqual(["reset:$ ", "日本語\r\n"]);
    expect(at.calls()).toEqual([["session_terminals.open", undefined, undefined]]);
  });

  it("上限を超える長さの貼り付けは、文字の組を割らずに分けて送る", async () => {
    const at = session();
    const { number, relay } = await openOne(at);
    const text = `${"a".repeat(TERMINAL_LIMITS.maxInputChars - 1)}😀b`;
    at.terminals.input(number, text);
    await arrived(relay, "input", 2);
    const parts = relay.got.flatMap(({ request }) => (request.op === "input" ? [request.data] : []));
    expect(parts[1]).toBe("😀b");
    expect(parts.join("") === text).toBe(true);
  });

  it("終わったタブで開き直すと、同じタブに新しい ID のシェルを、別の番号で開く", async () => {
    const at = session();
    const { number, relay, channel } = await openOne(at);
    await relay.reply(channel, { event: "exit", reason: "exited", code: 0 });
    await until(() => expect(at.status().kind).toBe("ended"));
    at.terminals.reopen(number);
    await arrived(relay, "open", 2);
    const again = relay.got.at(-1)!;
    expect(again.request).toMatchObject({ terminal_id: "trm_2" });
    expect(again.channel).not.toBe(channel);
    expect(Relay.made).toHaveLength(1);
  });

  it("閉じると、中継と API の両方でシェルを終える", async () => {
    const at = session();
    const { number, relay } = await openOne(at);
    at.terminals.close(number);
    await arrived(relay, "close");
    expect([at.statuses(), at.calls().at(-1)]).toEqual([[], ["session_terminals.close", "trm_1", undefined]]);
  });

  it("開く答えを待つ間に閉じたら、答えで届いたシェルを終える", async () => {
    const at = session();
    at.terminals.close(at.start());
    await until(() => expect(at.calls().at(-1)).toEqual(["session_terminals.close", "trm_1", undefined]));
  });

  it("別の接続に移ったターミナルは終わりとして出し、閉じてもシェルを終えない", async () => {
    const at = session();
    const { number, relay, channel } = await openOne(at);
    await relay.reply(channel, { event: "exit", reason: "taken", code: null });
    await until(() => expect(at.status()).toMatchObject({ kind: "ended", reason: "taken" }));
    at.terminals.close(number);
    expect(at.calls().map(([name]) => name)).toEqual(["session_terminals.open"]);
  });
});

describe("中継の 1 本を使い回す", () => {
  it("2 つのターミナルとエディターが、同時に使い始めても 1 本を使う", async () => {
    const at = session();
    at.start();
    at.start();
    at.files.hold(at.client);
    await until(() => expect(at.calls()).toHaveLength(2));
    relayOf(0).link();
    await arrived(relayOf(0), "open", 2);
    expect(new Set(relayOf(0).got.map(({ channel }) => channel)).size).toBe(2);
    expect(Relay.made).toHaveLength(1);
    expect(at.calls()).toEqual([
      ["session_terminals.open", undefined, undefined],
      ["session_terminals.open", undefined, "edt_1"],
    ]);
  });

  it("エディターがつないでいれば、その中継で開く。ターミナルがある間は、エディターを使い終えても切らない", async () => {
    const at = session();
    const release = at.files.hold(at.client);
    await until(() => expect(Relay.made).toHaveLength(1));
    relayOf(0).link();
    const number = at.start();
    await arrived(relayOf(0), "open");
    expect(at.calls()).toEqual([["session_editors.open", undefined, undefined], ["session_terminals.open", undefined, "edt_1"]]);
    release();
    await vi.advanceTimersByTimeAsync(EDITOR_LINGER_MS + 1);
    expect(relayOf(0).readyState).toBe(Relay.OPEN);
    at.terminals.close(number);
    await vi.advanceTimersByTimeAsync(EDITOR_LINGER_MS + 1);
    expect([relayOf(0).readyState, at.calls().at(-1)]).toEqual([Relay.CLOSED, ["session_editors.close", undefined, "edt_1"]]);
  });

  it("無通信で切れないための通は、ターミナルを使う間だけ流す", async () => {
    const at = session();
    at.files.hold(at.client);
    await until(() => expect(Relay.made).toHaveLength(1));
    const relay = relayOf(0);
    relay.link();
    await until(() => expect(at.files.getState().linked).toBe(true));
    await vi.advanceTimersByTimeAsync(RELAY_LIMITS.keepAliveMs * 2);
    expect(relay.packets).toBe(0);
    at.start();
    await arrived(relay, "open");
    // open の受け取りが返り、送り待ちが無くなってから数える
    await relay.reply(relay.got[0]!.channel, OPENED);
    await until(() => expect(at.status().kind).toBe("open"));
    const before = relay.packets;
    await vi.advanceTimersByTimeAsync(RELAY_LIMITS.keepAliveMs);
    await until(() => expect(relay.packets).toBe(before + 1));
  });

  it("ターミナルを断られても、エディターは中継を開ける", async () => {
    const at = session();
    at.refusals.push("terminal_limit");
    at.start();
    at.files.hold(at.client);
    await until(() => expect(Relay.made).toHaveLength(1));
    expect([at.status(), at.files.getState().opened]).toEqual([{ kind: "blocked", block: "limit" }, true]);
  });
});

describe("つなぎ直す", () => {
  it("中継が切れたら、新しい中継で同じ ID を認めてもらい、送り直された表示から続ける。切れている間の入力は捨てる", async () => {
    const at = session();
    const { number, relay, channel } = await openOne(at);
    relay.drop();
    await until(() => expect(Relay.made).toHaveLength(2));
    expect(at.status().kind).toBe("reconnecting");
    at.terminals.input(number, "lost");
    at.terminals.resize(number, { cols: 90, rows: 20 });
    relayOf(1).link();
    await arrived(relayOf(1), "open");
    expect(at.calls().slice(1)).toEqual([["session_editors.open", undefined, undefined], ["session_editors.close", undefined, "edt_1"], ["session_terminals.open", "trm_1", "edt_2"]]);
    expect(relayOf(1).got).toEqual([{ channel, request: { op: "open", terminal_id: "trm_1", cols: 90, rows: 20 } }]);
    await relayOf(1).reply(channel, { event: "opened", resumed: true, screen: "続き" });
    await until(() => expect(at.status().kind).toBe("open"));
    expect(at.shown.at(-1)).toBe("reset:続き");
  });

  it("切れている間に終わっていたら、終わりを出す", async () => {
    const at = session();
    const { relay } = await openOne(at);
    at.refusals.push("terminal_closed");
    relay.drop();
    await until(() => expect(Relay.made).toHaveLength(2));
    relayOf(1).link();
    await until(() => expect(at.status()).toEqual({ kind: "ended", reason: null, code: null }));
  });

  it("オフラインでつなぎ直せなかったターミナルは、オンラインに戻ると同じ ID で続ける", async () => {
    const at = session();
    const { relay } = await openOne(at);
    vi.mocked(at.client.call).mockRejectedValueOnce(new Error("offline"));
    at.terminals.check({ ...RUNNING, online: false });
    relay.drop();
    await until(() => expect(at.status()).toEqual({ kind: "blocked", block: "failed" }));
    expect(at.terminals.getState().block).toBe("offline");
    at.terminals.check(RUNNING);
    await until(() => expect(Relay.made).toHaveLength(2));
    relayOf(1).link();
    await arrived(relayOf(1), "open");
    expect(relayOf(1).got[0]!.request).toMatchObject({ op: "open", terminal_id: "trm_1" });
  });

  it("nd ランタイムが ID をまだ知らなければ、待って送り直し、上限を過ぎたら開けないことを出す", async () => {
    const at = session();
    at.start();
    await until(() => expect(Relay.made).toHaveLength(1));
    const relay = relayOf(0);
    relay.link();
    await arrived(relay, "open");
    const { channel } = relay.got[0]!;
    const unknown = { event: "refused", reason: "unknown" } as const;
    at.terminals.receive(channel, encodeTerminalEvent(unknown));
    await vi.advanceTimersByTimeAsync(TERMINAL_UNKNOWN_WAIT_MS);
    await arrived(relay, "open", 2);
    expect(at.status().kind).toBe("opening");
    for (let i = 0; i < TERMINAL_UNKNOWN_TRIES; i += 1) at.terminals.receive(channel, encodeTerminalEvent(unknown));
    expect(at.status()).toEqual({ kind: "blocked", block: "failed" });
  });
});

describe("タブの一覧と開けない理由", () => {
  it("8 つまで足し、閉じて空いた番号を次に使う", () => {
    const { terminals } = session();
    expect(Array.from({ length: 9 }, () => terminals.add())).toEqual([1, 2, 3, 4, 5, 6, 7, 8, null]);
    expect(terminals.getState().block).toBe("limit");
    terminals.close(3);
    expect([terminals.getState().block, terminals.add()]).toEqual([null, 3]);
  });

  it.each([
    ["オフライン", { ...RUNNING, online: false }, "offline"],
    ["持ち主でない", { ...RUNNING, container: null }, "others"],
    ["止まったセッション", { ...RUNNING, container: { state: "stopped" } }, "stopped"],
    ["PC がつながっていない", { ...RUNNING, machine: { state: "offline", paused: false } }, "disconnected"],
  ] as const)("%s なら API を呼ばずに理由を出し、直ったら開く", async (_name, facts, block) => {
    const at = session();
    at.terminals.check(facts);
    at.start();
    expect([at.terminals.getState().block, at.status(), at.calls()]).toEqual([block, { kind: "blocked", block }, []]);
    at.terminals.check(RUNNING);
    await until(() => expect(at.calls()).toHaveLength(1));
  });

  it.each([
    ["terminal_not_owner", "others"],
    ["session_not_running", "stopped"],
    ["machine_offline", "disconnected"],
    ["runtime_outdated", "outdated"],
    ["terminal_limit", "limit"],
    ["editors_unavailable", "unavailable"],
    ["feature_disabled", "unavailable"],
    ["team_not_enabled", "failed"],
  ])("API が %s で断ると %s を出し、もう一度開ける", async (reason, block) => {
    const at = session();
    at.refusals.push(reason);
    const number = at.start();
    await until(() => expect(at.status()).toEqual({ kind: "blocked", block }));
    expect(Relay.made).toHaveLength(0);
    at.terminals.reopen(number);
    await until(() => expect(Relay.made).toHaveLength(1));
  });

  it("PC の Docker の接続先で開けないことを出す", async () => {
    const at = session();
    at.start();
    await until(() => expect(Relay.made).toHaveLength(1));
    relayOf(0).link();
    await arrived(relayOf(0), "open");
    await relayOf(0).reply(relayOf(0).got[0]!.channel, { event: "refused", reason: "endpoint" });
    await until(() => expect(at.status()).toEqual({ kind: "blocked", block: "endpoint" }));
  });

  it("サインアウトなどで捨てると、タブも中継も残さない", async () => {
    const at = session();
    const { relay } = await openOne(at);
    forgetSessionFiles();
    expect([at.statuses(), relay.readyState]).toEqual([[], Relay.CLOSED]);
  });
});
