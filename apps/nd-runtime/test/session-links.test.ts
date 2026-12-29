import { randomBytes } from "node:crypto";
import { Duplex, PassThrough } from "node:stream";
import { CHANNEL_PROTOCOL, RPC_ERROR } from "@nd-factory/contracts/runtime-channel";
import { decodeTerminalReply, type TerminalEvent } from "@nd-factory/core/terminal-relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkEnd, LinkItem, SessionLink } from "../src/session-links.ts";
import { createSessionTerminals } from "../src/session-terminals.ts";
import { sessionNames } from "../src/session-containers.ts";
import { sha256Hex } from "../src/tail.ts";
import { replying, speaking } from "./fixtures/runtime-container.ts";
import { createLinkWorld, LINK_SIDES, type LinkWorld, type LinkWorldOptions } from "./fixtures/session-links.ts";
import { MACHINE_ID } from "./support.ts";

// セッションのつなぎを、nd ランタイムのコンテナの部分か本体に開かせる振り分けと、コンテナの部分が切れた・替わったとき（#2915）。
// エディター・手元の Chrome・ターミナルの動きは、editor-links・nd-browser・session-terminals のテストが、両方の側で確かめる

const SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const TERMINAL = "trm_01890a5d-ac96-774b-bcce-000000000001";
const CONTAINER = sessionNames(SESSION, MACHINE_ID).container;
const FILES = { kind: "files", session_id: SESSION, repository: "acme/web" } as const;
const PART_FILE = "nd-runtime-container.mjs";

let world: LinkWorld;
/** 打ったコンテナの中のプログラム。書かれた 1 行を answer が答える */
let programs: { args: readonly string[]; input: PassThrough; output: PassThrough; killed: boolean }[];
let shells: { out: PassThrough; ends: number }[];
afterEach(async () => await world.close());

async function setup(side: (typeof LINK_SIDES)[number], over: LinkWorldOptions = {}): Promise<void> {
  programs = [];
  shells = [];
  world = await createLinkWorld(side, [SESSION], {
    exec: async (args) => {
      const one = { args, input: new PassThrough(), output: new PassThrough(), killed: false };
      programs.push(one);
      return {
        stream: Duplex.from({ readable: one.output, writable: one.input }).on("error", () => undefined),
        kill: () => {
          one.killed = true;
          one.output.end();
        },
      };
    },
    openShell: async () => {
      const shell = { out: new PassThrough(), ends: 0 };
      shells.push(shell);
      return { stream: shell.out, resize: async () => undefined, exitCode: async () => 0, end: async () => void (shell.ends += 1) };
    },
    ...over,
  });
}

const openFiles = async (): Promise<{ link: SessionLink; items: LinkItem[]; ends: LinkEnd[] }> => {
  const [items, ends]: [LinkItem[], LinkEnd[]] = [[], []];
  const link = await world.links.open(FILES, { onItem: (item) => void items.push(item), onEnd: (end) => void ends.push(end) });
  return { link, items, ends };
};
const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 10_000, interval: 2 });
const throughPart = (): boolean => world.part.calls.some((args) => args.includes("agent"));

/** ターミナルを 1 つ開き、映している相手に届いた知らせを返す */
async function openTerminal(): Promise<{ terminals: ReturnType<typeof createSessionTerminals>; events: TerminalEvent[] }> {
  const events: TerminalEvent[] = [];
  const terminals = createSessionTerminals({ links: world.links, log: () => undefined, onUnlinked: () => undefined });
  terminals.accept([{ session_id: SESSION, terminal_id: TERMINAL, action: "open" }]);
  const seat = terminals.connect({ session_id: SESSION, repository: "acme/web" } as Parameters<typeof terminals.connect>[0], {
    send: (_channel, data) => {
      const reply = decodeTerminalReply(data);
      if (reply !== null && !(reply instanceof Uint8Array)) events.push(reply);
    },
    busy: () => false,
  });
  seat.receive(1, new TextEncoder().encode(JSON.stringify({ op: "open", terminal_id: TERMINAL, cols: 80, rows: 24 })));
  await until(() => expect(events).toMatchObject([{ event: "opened" }]));
  return { terminals, events };
}

describe("どちらの側で開くか", () => {
  it("つなぎの仕事を名乗らないコンテナの部分には頼まず、本体で開く", async () => {
    await setup("本体");
    const empty = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
    world.part.agent = speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL - 1, jobs: ["read_approvals"] } }], sha256Hex, empty);
    await world.renew();
    expect(world.container.open()).toBe(true);
    const { items } = await openFiles();
    programs[0]!.output.write('{"event":"changed","path":"a.md","sha256":null}\n');
    await until(() => expect(items).toHaveLength(1));
    // 前の版の通り道は閉じず、会話の収集を続ける
    expect(world.container.open()).toBe(true);
  });

  it("開いている途中でコンテナの部分が切れたら、本体で開き直す", async () => {
    await setup("コンテナの部分");
    let first = true;
    world.part.run = async () => {
      if (first) world.part.cut();
      first = false;
      return { code: 0, stdout: `id-${CONTAINER} ${MACHINE_ID} session`, stderr: "" };
    };
    const { items } = await openFiles();
    expect(world.container.open()).toBe(false);
    const alive = programs.filter(({ killed }) => !killed);
    expect(alive).toHaveLength(1);
    alive[0]!.output.write('{"event":"changed","path":"a.md","sha256":null}\n');
    await until(() => expect(items).toHaveLength(1));
  });

  it("本体で開いたつなぎは、後からコンテナの部分が動いても、終わるまで本体が運ぶ", async () => {
    await setup("本体");
    const { link, items, ends } = await openFiles();
    await world.renew();
    expect(world.container.open()).toBe(true);
    link.send(3, Buffer.from(JSON.stringify({ op: "list", path: "" })));
    await until(() => expect(String(programs[0]!.input.read())).toContain('"id":3'));
    programs[0]!.output.write('{"id":3,"ok":true,"entries":[]}\n');
    await until(() => expect(items.map(({ channel }) => channel)).toEqual([3]));
    expect([programs.length, ends]).toEqual([1, []]);
  });
});

describe("コンテナの部分が切れたとき", () => {
  it("開いていたプログラムとシェルを止め、失われたと知らせる。セッションのコンテナは止めず、次は本体で開ける", async () => {
    await setup("コンテナの部分");
    const { ends } = await openFiles();
    const { terminals, events } = await openTerminal();
    world.part.cut();
    await until(() => expect([ends, events.at(-1)]).toEqual([[{ lost: true, code: null }], { event: "exit", reason: "stopped", code: null }]));
    await until(() => expect([programs[0]!.killed, shells[0]!.ends]).toEqual([true, 1]));
    expect(terminals.report()).toMatchObject({ open: 0, ended: 1, ids: [] });

    const { items } = await openFiles();
    programs[1]!.output.write('{"event":"changed","path":"a.md","sha256":null}\n');
    await until(() => expect(items).toHaveLength(1));
    const touched = world.part.calls.filter(([command]) => ["stop", "kill", "rm", "restart"].includes(command!));
    expect(touched.flat().filter((arg) => arg.includes(CONTAINER))).toEqual([]);
    expect(world.part.containers.get(CONTAINER)?.running).toBe(true);
  });

  it("新しいコンテナの部分には、開いているターミナルが終わってから替える", async () => {
    const using: { terminals?: ReturnType<typeof createSessionTerminals> } = {};
    await setup("コンテナの部分", { inUse: () => (using.terminals?.report().open ?? 0) > 0 });
    const { terminals, events } = await openTerminal();
    using.terminals = terminals;
    const opened = () => world.part.calls.filter((args) => args.includes("agent")).length;
    await world.renew("// 新しいコンテナの部分\n");
    expect([opened(), events.length, shells[0]!.ends]).toEqual([1, 1, 0]);

    terminals.accept([{ session_id: SESSION, terminal_id: TERMINAL, action: "close" }]);
    await until(() => expect(terminals.report().open).toBe(0));
    await world.container.keep();
    expect([opened(), world.container.open(), events.at(-1)]).toEqual([2, true, { event: "exit", reason: "closed", code: null }]);
  });
});

describe("コンテナの部分が、つなぎの仕事だけに失敗したとき", () => {
  const OPEN = { error: null };
  const REFUSED = { error: { code: RPC_ERROR.internal, message: "行えませんでした" } };
  /** 名乗ったつなぎの仕事のうち `failing` だけを断る。開いた後の続きには答えない */
  const failingAt = async (failing: string): Promise<string[]> => {
    const asked: string[] = [];
    await setup("本体");
    world.part.agent = replying(["session_link_open", "session_link_send", "session_link_receive", "session_link_close"], (method) => {
      asked.push(method);
      if (method === failing) return REFUSED;
      if (method === "session_link_open") return { result: OPEN };
      return method === "session_link_close" ? { result: { clean: true } } : undefined;
    });
    await world.renew();
    return asked;
  };

  it("開くのを断られたら、開きかけを閉じさせて本体で開く。通り道は閉じない", async () => {
    const asked = await failingAt("session_link_open");
    const { items } = await openFiles();
    programs[0]!.output.write('{"event":"changed","path":"a.md","sha256":null}\n');
    await until(() => expect(items).toHaveLength(1));
    await until(() => expect(asked).toContain("session_link_close"));
    expect(world.container.open()).toBe(true);
  });

  it.each(["session_link_send", "session_link_receive"])("%s を断られたら、開いた側を閉じさせ、失われたと 1 回だけ知らせる", async (failing) => {
    const asked = await failingAt(failing);
    const { link, ends } = await openFiles();
    link.send(1, Buffer.from("{}"));
    await until(() => expect(ends).toEqual([{ lost: true, code: null }]));
    await until(() => expect(asked.filter((method) => method === "session_link_close")).toHaveLength(1));
    expect(world.container.open()).toBe(true);
  });
});

describe.each(LINK_SIDES)("運ぶ中身（%s）", (side) => {
  it("開ける大きさの上限（10 MB）のファイルを、書くときも読むときも崩さない", async () => {
    await setup(side);
    const { link, items } = await openFiles();
    const content = randomBytes(5 * 1024 * 1024).toString("hex");
    const chunks: Buffer[] = [];
    programs[0]!.input.on("data", (chunk: Buffer) => void chunks.push(chunk));
    expect(link.send(1, Buffer.from(JSON.stringify({ op: "write", path: "a.txt", content, base: null })))).toBe(true);
    await until(() => expect(chunks.at(-1)?.at(-1)).toBe(0x0a));
    expect(sha256Hex((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { content: string }).content)).toBe(sha256Hex(content));

    // 子のプロセスの標準出力は、多くて 64 KB ずつ届く
    const line = Buffer.from(`${JSON.stringify({ id: 1, ok: true, content })}\n`);
    for (let at = 0; at < line.length; at += 65_536) programs[0]!.output.write(line.subarray(at, at + 65_536));
    await until(() => expect(items).toHaveLength(1));
    expect(sha256Hex((JSON.parse(Buffer.from(items[0]!.data).toString("utf8")) as { content: string }).content)).toBe(sha256Hex(content));
  }, 30_000);
});

it("コンテナの部分に渡すのは、配布物の写しと共有のボリュームだけで、Docker のソケットも端末キーも渡さない", async () => {
  await setup("コンテナの部分");
  await openFiles();
  await openTerminal();
  expect(throughPart()).toBe(true);
  const own = world.part.calls.filter((args) => args.some((arg) => arg.startsWith("nd-runtime")));
  expect(own.filter(([command]) => command === "run").map((args) => args.filter((_arg, i) => ["--mount", "--volume", "-v", "--network", "--env", "-e"].includes(args[i - 1] ?? "")))).toEqual([["none", "type=volume,src=nd-relay,dst=/nd-relay", "type=volume,src=nd-runtime-state,dst=/nd-runtime-state"]]);
  expect(own.filter(([command]) => command === "cp").map((args) => args.at(-1))).toEqual([`nd-runtime:/opt/nd-runtime/${PART_FILE}`]);
  expect(own.filter((args) => args.includes("agent"))).toEqual([["exec", "-i", "nd-runtime", "node", `/opt/nd-runtime/${PART_FILE}`, "agent"]]);
  expect(own.flat().join(" ")).not.toMatch(/docker\.sock|device-key|\.pem/);
});
