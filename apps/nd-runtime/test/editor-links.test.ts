import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { EDITOR_FILE_EVENT_CHANNEL } from "@nd-factory/core/editor-files";
import type { SessionEditorInstruction, SessionTerminalInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { CarryOmitted } from "@nd-factory/contracts/session-carry";
import { createRelayEndpoint, EDITOR_TICKET_HEADER, RELAY_KINDS, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";
import { decodeTerminalReply, type TerminalRequest } from "@nd-factory/core/terminal-relay";
import headless from "@xterm/headless";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createEditorLinks, type EditorExec, type EditorLinkDeps, type EditorLinks } from "../src/editor.ts";
import { editorFilesCommand } from "../src/editor-files.ts";
import { createCarryOmittedStore } from "../src/session-carry-omitted.ts";
import { sessionNames } from "../src/session-containers.ts";
import { createSessionTerminals } from "../src/session-terminals.ts";
import type { TerminalShell } from "../src/terminal-shell.ts";
import { createLinkWorld, LINK_SIDES, type LinkWorld } from "./fixtures/session-links.ts";
import { MACHINE_ID } from "./support.ts";

// nd ランタイムが中継へつなぎ、ファイルの操作を docker exec の 1 本で運ぶこと（session-editor.md の「開くまでの流れ」「中継の運び方」「切るとき」）。
// 偽の中継は、nd ランタイムの接続を ws で受け、通の中身を開かずに、ブラウザーの側（運び方の片端）との間で、届く順を入れ替えながら渡す

const TICKET = "T".repeat(43);
const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000051";
const EDITOR = "edt_01890a5d-ac96-774b-bcce-000000000001";

type Exec = (args: readonly string[]) => Promise<EditorExec>;
/** ファイルの操作のプログラムを起こす docker の引数 */
const FILES_ARGS = ["exec", "--interactive", "--user", "node", `id-${sessionNames(SESSION, MACHINE_ID).container}`, "bash", "/opt/nd-session/session.sh", "editor-files", "acme/web"];

let root: string;
let world: LinkWorld;
let exec: Exec;
let openShell: () => Promise<TerminalShell>;
let relay: WebSocketServer;
let relayUrl: string;
let links: EditorLinks | null;
/** 打った docker exec の引数と、止めたか */
const execs: { args: readonly string[]; killed: boolean }[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-editor-links-"));
  relay = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => relay.on("listening", resolve));
  relayUrl = `ws://127.0.0.1:${(relay.address() as { port: number }).port}/acme-test-ws`;
  execs.length = 0;
  links = null;
});

afterEach(async () => {
  links?.closeAll();
  for (const client of relay.clients) client.terminate();
  await new Promise((resolve) => relay.close(resolve));
  await rm(root, { recursive: true, force: true });
});

type Browser = {
  readonly endpoint: RelayEndpoint;
  readonly got: RelayItem[];
  /** 中継が受けた nd ランタイムの接続の頭 */
  readonly upgrade: IncomingMessage;
  readonly frames: string[];
  readonly runtime: WebSocket;
  /** 真の間、nd ランタイムからの通をブラウザーへ届けない。偽に戻すと、止めていた分から続ける */
  hold(on: boolean): void;
};

/** 偽の中継で nd ランタイムの接続を受け、ブラウザーの側の片端と結ぶ。通は 0〜4 ミリ秒の遅れをばらばらに足して、届く順を入れ替える */
async function browserSide(): Promise<Browser> {
  const [runtime, upgrade] = await new Promise<[WebSocket, IncomingMessage]>((resolve) => relay.once("connection", (ws, req) => resolve([ws, req])));
  const got: RelayItem[] = [];
  const frames: string[] = [];
  const later = (run: () => void): void => void setTimeout(run, Math.floor(Math.random() * 5));
  const endpoint = await createRelayEndpoint("browser", { send: (text) => later(() => runtime.readyState === WebSocket.OPEN && runtime.send(text)) }, (items) => got.push(...items), { retransmitMs: 200 });
  let held: string[] | null = null;
  const deliver = (text: string): void => later(() => void endpoint.receive(text));
  runtime.on("message", (data: Buffer) => {
    const text = data.toString("utf8");
    frames.push(text);
    if (held === null) deliver(text);
    else held.push(text);
  });
  const hold = (on: boolean): void => {
    const waiting = held ?? [];
    held = on ? waiting : null;
    if (!on) waiting.forEach(deliver);
  };
  endpoint.start();
  return { endpoint, got, upgrade, frames, runtime, hold };
}

function start(over: { log?: (kind: string, fields?: Record<string, unknown>) => void; exec?: Exec; omitted?: EditorLinkDeps["omitted"]; terminals?: EditorLinkDeps["terminals"] } = {}): EditorLinks {
  exec =
    over.exec ??
    (async (args) => {
      const one = { args, killed: false };
      execs.push(one);
      return { stream: Duplex.from({ readable: new PassThrough(), writable: new PassThrough() }), kill: () => void (one.killed = true) };
    });
  links = createEditorLinks({
    links: world.links,
    omitted: over.omitted ?? (async () => ({ ok: false, error: "not_found" })),
    terminals: over.terminals ?? createSessionTerminals({ links: world.links, log: () => undefined, onUnlinked: () => undefined }),
    log: over.log ?? (() => undefined),
    relayOptions: { retransmitMs: 200 },
  });
  return links;
}

const instruction = (over: Partial<SessionEditorInstruction> = {}): SessionEditorInstruction => ({ session_id: SESSION, editor_id: EDITOR, repository: "acme/web", relay_url: relayUrl, ticket: TICKET, ...over }) as SessionEditorInstruction;

async function linked(over: Parameters<typeof start>[0] = {}, editor: Partial<SessionEditorInstruction> = {}): Promise<Browser> {
  const waiting = browserSide();
  start(over).accept([instruction(editor)]);
  return await waiting;
}

const until = (done: () => boolean): Promise<void> => vi.waitFor(() => expect(done()).toBe(true), { timeout: 10_000, interval: 5 });

describe.each(LINK_SIDES)("コンテナの中のプログラムとやり取りするのが%s", (side) => {
  beforeEach(async () => {
    world = await createLinkWorld(side, [SESSION], { exec: (args) => exec(args), openShell: () => openShell() });
  });
  afterEach(async () => await world.close());

  describe("中継へのつなぎ", () => {
    it("チケットはヘッダーだけに載せ、URL にも Origin にも出さない", async () => {
      const browser = await linked();
      expect(browser.upgrade.headers[EDITOR_TICKET_HEADER]).toBe(TICKET);
      expect(browser.upgrade.headers.origin).toBeUndefined();
      expect(browser.upgrade.url).toBe("/acme-test-ws");
      expect(browser.upgrade.url).not.toContain(TICKET);
    });

    it("中継が nd ランタイムの接続を切ると、そのエディターの docker exec を止める", async () => {
      const browser = await linked();
      await until(() => links?.size() === 1);
      expect(links?.size()).toBe(1);
      browser.runtime.close();
      await until(() => execs[0]?.killed === true);
      await until(() => links?.size() === 0);
    });

    it.runIf(side === "コンテナの部分")("コンテナの部分が途中で切れたら中継も切り、フロントがつなぎ直したエディターは本体で開く", async () => {
      const first = await linked();
      await until(() => execs.length === 1 && links?.size() === 1);
      world.part.cut();
      await until(() => links?.size() === 0 && first.runtime.readyState === WebSocket.CLOSED);
      expect(execs[0]?.killed).toBe(true);

      const again = browserSide();
      links?.accept([instruction({ editor_id: "edt_01890a5d-ac96-774b-bcce-000000000002" })]);
      await again;
      await until(() => execs.length === 2 && links?.size() === 1);
      expect(execs[1]).toEqual({ args: FILES_ARGS, killed: false });
    });

    it("ファイルの操作を待たずに、中継へつなぐのと並べて docker exec を 1 本だけ打つ", async () => {
      start().accept([instruction()]);
      await until(() => execs.length > 0);
      expect(execs.map(({ args }) => args)).toEqual([FILES_ARGS]);
    });

    it("中継に断られたら（期限の切れた・使い終えたチケット）、つながずに忘れる。ログにはチケットを書かない", async () => {
      relay.removeAllListeners("connection");
      relay.options.verifyClient = (_info: unknown, done: (ok: boolean, code?: number) => void) => done(false, 401);
      const logs: unknown[] = [];
      start({ log: (kind, fields) => logs.push([kind, fields]) }).accept([instruction()]);
      await until(() => logs.some((one) => (one as [string])[0] === "editor_refused"));
      await until(() => links?.size() === 0);
      // 先に始めた docker exec も残さない
      await until(() => execs[0]?.killed === true);
      expect(logs).toContainEqual(["editor_refused", { status: 401 }]);
      expect(JSON.stringify(logs)).not.toContain(TICKET);
    });

    it("同じエディターを 2 回受けても、つなぐのは 1 本だけ", async () => {
      const waiting = browserSide();
      const started = start();
      started.accept([instruction()]);
      started.accept([instruction()]);
      await waiting;
      expect(relay.clients.size).toBe(1);
    });

    it("ファイルの操作でない種類の項目（前の版のフロントが送る VS Code の通信）は捨て、コンテナへ渡さない", async () => {
      const browser = await linked();
      // 開く（1）・HTTP の要求（5）・ファイルの行を開く（7）
      for (const kind of [1, 5, 7]) browser.endpoint.send({ channel: kind, kind, data: new TextEncoder().encode("/") });
      // 続けて送った形の違う操作の答えが返れば、前の 3 つはもう受け終えている
      browser.endpoint.send({ channel: 9, kind: RELAY_KINDS.files, data: new TextEncoder().encode("{}") });
      await until(() => browser.got.length > 0);
      expect(browser.got.map((item) => item.channel)).toEqual([9]);
    });
  });

  describe("引き継がなかったものの一覧", () => {
    const OTHER = "ses_01890a5d-ac96-774b-bcce-000000000052";
    const SECRET_NAME = "secret-plan.md";

    async function ask(browser: Browser, channel: number, body: unknown): Promise<unknown> {
      browser.endpoint.send({ channel, kind: RELAY_KINDS.carry, data: new TextEncoder().encode(JSON.stringify(body)) });
      await until(() => browser.got.some((item) => item.channel === channel));
      const item = browser.got.find((one) => one.channel === channel);
      expect(item?.kind).toBe(RELAY_KINDS.carry);
      return JSON.parse(new TextDecoder().decode(item?.data));
    }

    it("接続を開いたセッションの一覧だけを答える。名前は中継にもログにも平文で出ない", async () => {
      const store = createCarryOmittedStore(root, "received");
      const own: CarryOmitted[] = [{ path: SECRET_NAME, bytes: 60_000_000, reason: "file_limit" }];
      await store.write(SESSION, own);
      await store.write(OTHER, [{ path: "other-session.md", bytes: 1, reason: "ignored" }]);
      const logged: string[] = [];
      const browser = await linked({ omitted: store.read, log: (kind, fields) => logged.push(JSON.stringify({ kind, fields })) });

      expect(await ask(browser, 1, { op: "omitted" })).toEqual({ ok: true, omitted: own });
      // ほかのセッションを指す要求は、形が違うので断る
      expect(await ask(browser, 2, { op: "omitted", session_id: OTHER })).toEqual({ ok: false, error: "failed" });
      // 自分の一覧が無くなっても、ほかのセッションの一覧に替えない
      await store.remove(SESSION);
      expect(await ask(browser, 3, { op: "omitted" })).toEqual({ ok: false, error: "not_found" });

      const seen = [...browser.frames, ...logged].join("\n");
      for (const text of [SECRET_NAME, Buffer.from(SECRET_NAME).toString("base64")]) expect(seen).not.toContain(text);
    });
  });

  describe("移動済みのセッションの接続（carry_only）", () => {
    it("元の PC に残した一覧だけを答え、ファイルの操作には答えず、コンテナの中のプログラムも打たない", async () => {
      const left: CarryOmitted[] = [{ path: "secret-plan.md", bytes: 12, reason: "ignored" }];
      const browser = await linked({ omitted: async (_session, from) => (from === "left" ? { ok: true, omitted: left, left_bytes: 34 } : { ok: false, error: "failed" }) }, { carry_only: true });
      const send = (channel: number, kind: number, body: unknown): void => browser.endpoint.send({ channel, kind, data: new TextEncoder().encode(JSON.stringify(body)) });
      send(1, RELAY_KINDS.files, { op: "list", path: "" });
      send(2, RELAY_KINDS.files, {});
      // 続けて送った一覧の要求の答えが返れば、前の 2 つはもう受け終えている
      send(3, RELAY_KINDS.carry, { op: "omitted" });
      await until(() => browser.got.length > 0);
      expect(browser.got.map(({ channel }) => channel)).toEqual([3]);
      expect(JSON.parse(new TextDecoder().decode(browser.got[0]?.data))).toEqual({ ok: true, omitted: left, left_bytes: 34 });
      expect(execs).toEqual([]);
      expect(browser.frames.join("\n")).not.toContain("secret-plan.md");
    });
  });

  describe("ターミナルの大量の出力", () => {
    const TERMINAL = "trm_01890a5d-ac96-774b-bcce-000000000001";
    const PROMPT = "^C\r\n$ ";
    /** Ctrl+C を送ってから入力待ちが届くまでの出力の上限。docs/nd-factory/terminal-panel.md の「先に溜める出力の上限」の値 */
    const AHEAD_MAX = 384 * 1024;
    const CHUNK_BYTES = 64 * 1024;
    /** 縮まない文字の行 */
    const noise = (): Buffer => Buffer.from(randomBytes(CHUNK_BYTES / 2).toString("hex").replace(/.{62}(?=..)/g, "$&\r\n").slice(0, CHUNK_BYTES));

    /** 読まれる限り出力を出し続け、Ctrl+C を受けると、Docker の側に残っていた分を出してから入力待ちに戻るシェル。その後は、打った文字に答える */
    function floodingShell(leftover: number) {
      const made: Buffer[] = [];
      let left = Infinity;
      const say = (chunk: Buffer): void => {
        made.push(chunk);
        stream.push(chunk);
      };
      const stream: Duplex = new Duplex({
        read: () => {
          if (left < 0) return;
          left -= 1;
          say(left < 0 ? Buffer.from(PROMPT) : noise());
        },
        write: (chunk: Buffer, _encoding, done) => {
          if (chunk.includes("\x03")) left = leftover / CHUNK_BYTES;
          else say(Buffer.from(`ran ${chunk.toString()}\r\n$ `));
          done();
        },
      });
      return { made, shell: { stream, resize: async () => undefined, exitCode: async () => 0, end: async () => undefined } satisfies TerminalShell };
    }

    /** ブラウザーと同じに、知らせの表示で置き直し、出力を書き足した端末の表示 */
    async function shown(replies: readonly (Uint8Array | string)[]): Promise<string> {
      const screen = new headless.Terminal({ cols: 80, rows: 24, scrollback: 1_000, allowProposedApi: true });
      for (const reply of replies) {
        if (typeof reply === "string") screen.reset();
        await new Promise<void>((resolve) => screen.write(reply, resolve));
      }
      const { active } = screen.buffer;
      return Array.from({ length: active.length }, (_, row) => active.getLine(row)?.translateToString(true) ?? "").join("\n").trimEnd();
    }

    /** シェルを開いたブラウザー。replies は、届いた表示（文字）と出力（バイト列） */
    async function opened(shell: TerminalShell) {
      openShell = async () => shell;
      const terminals = createSessionTerminals({ links: world.links, log: () => undefined, onUnlinked: () => undefined });
      terminals.accept([{ session_id: SESSION, terminal_id: TERMINAL, action: "open" } as SessionTerminalInstruction]);
      const browser = await linked({ terminals });
      const request = (body: TerminalRequest): void => browser.endpoint.send({ channel: 1, kind: RELAY_KINDS.terminal, data: new TextEncoder().encode(JSON.stringify(body)) });
      const replies = (): (Uint8Array | string)[] =>
        browser.got.flatMap(({ data }): (Uint8Array | string)[] => {
          const reply = decodeTerminalReply(data);
          if (reply instanceof Uint8Array) return [reply];
          return reply?.event === "opened" ? [reply.screen] : [];
        });
      request({ op: "open", terminal_id: TERMINAL, cols: 80, rows: 24 });
      await until(() => replies().length > 0);
      return { browser, request, replies, terminals };
    }

    it.each([0, 2 * 1024 * 1024])("詰まっている間に Ctrl+C を送ると、Docker の側に %d バイト残っていても、決めた量までの出力の後に入力待ちが届き、表示も、次に打ったコマンドの結果も欠けない", async (leftover) => {
      const { made, shell } = floodingShell(leftover);
      const { browser, request, replies, terminals } = await opened(shell);
      const endsWith = (text: string): boolean => Buffer.from(replies().at(-1) ?? "").toString().endsWith(text);
      const outputBytes = (): number => replies().reduce((sum, reply) => sum + (typeof reply === "string" ? 0 : reply.length), 0);
      await until(() => outputBytes() > 0);

      browser.hold(true);
      // 溜められる所が埋まり、シェルの出力を読むのが止まるまで待つ
      let [last, same] = [0, 0];
      await until(() => {
        same = made.length === last ? same + 1 : 0;
        last = made.length;
        return same > 30;
      });
      const before = outputBytes();
      request({ op: "input", data: "\x03" });
      await until(() => made.at(-1)?.toString() === PROMPT);
      browser.hold(false);
      await until(() => endsWith("$ "));
      expect(outputBytes() - before).toBeLessThanOrEqual(AHEAD_MAX);

      request({ op: "input", data: "ls" });
      await until(() => endsWith("ran ls\r\n$ "));
      const whole = await shown(made);
      expect(whole).toMatch(/\^C\n\$ ran ls\n\$$/);
      expect(await shown(replies())).toBe(whole);
      // つなぎ直しても同じ表示になる
      const count = replies().length;
      request({ op: "open", terminal_id: TERMINAL, cols: 80, rows: 24 });
      await until(() => replies().length > count);
      expect(await shown(replies().slice(count))).toBe(whole);
      terminals.closeAll();
    }, 30_000);

    it("Ctrl+C の後すぐにシェルが終わっても、最後の表示が届く", async () => {
      const { made, shell } = floodingShell(0);
      const { browser, request, replies, terminals } = await opened(shell);
      browser.hold(true);
      await until(() => browser.frames.length > 4);
      request({ op: "input", data: "\x03" });
      await until(() => made.at(-1)?.toString() === PROMPT);
      shell.stream.push(null);
      browser.hold(false);
      await until(() => terminals.report().open === 0);
      await until(() => Buffer.from(replies().at(-1) ?? "").toString().endsWith("$ "));
    }, 30_000);

    it("Ctrl+C で止まらないコマンドでも、表示を送り直した後に出力の続きが届く", async () => {
      const { browser, request, replies, terminals } = await opened(floodingShell(Infinity).shell);
      browser.hold(true);
      await until(() => browser.frames.length > 4);
      request({ op: "input", data: "\x03" });
      browser.hold(false);
      const screens = (): number[] => replies().flatMap((reply, at) => (typeof reply === "string" ? [at] : []));
      await until(() => screens().length === 2 && replies().length > (screens()[1] ?? Infinity) + 1);
      terminals.closeAll();
    }, 30_000);
  });

  describe("ファイルの操作", () => {
    /** コンテナの中の editor-files を、docker exec -i の代わりにこの場で動かす。打った回数と引数を残す */
    const inProcess = (workspace: string, calls: (readonly string[])[]): Exec => async (args) => {
      calls.push(args);
      const input = new PassThrough();
      const output = new PassThrough();
      // テストを打つコンテナの、本物のプロジェクトの設定の写しを読まない
      void editorFilesCommand(workspace, input, output, async () => []);
      const stream = Duplex.from({ readable: output, writable: input });
      return { stream, kill: () => void input.end() };
    };

    async function request(browser: Browser, channel: number, body: Record<string, unknown>): Promise<Record<string, unknown>> {
      browser.endpoint.send({ channel, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify(body)) });
      await until(() => browser.got.some((item) => item.channel === channel && item.kind === RELAY_KINDS.files));
      const item = browser.got.find((one) => one.channel === channel && one.kind === RELAY_KINDS.files);
      return JSON.parse(new TextDecoder().decode(item?.data)) as Record<string, unknown>;
    }

    it("一覧・読む・書く・変わった知らせを docker exec の 1 本で運び、中継にもログにも中身を平文で出さない", async () => {
      const workspace = join(root, "demo");
      await mkdir(workspace);
      await writeFile(join(workspace, "plan.md"), "plain-secret-content-1\n");
      const calls: (readonly string[])[] = [];
      const logged: string[] = [];
      const browser = await linked({ exec: inProcess(workspace, calls), log: (kind, fields) => logged.push(JSON.stringify({ kind, fields })) });

      expect(await request(browser, 1, { op: "list", path: "" })).toEqual({ ok: true, entries: [{ name: "plan.md", kind: "file" }] });
      const read = await request(browser, 2, { op: "read", path: "plan.md" });
      expect(read).toMatchObject({ ok: true, content: "plain-secret-content-1\n" });
      expect(await request(browser, 3, { op: "watch", paths: ["plan.md"] })).toEqual({ ok: true });
      expect(await request(browser, 4, { op: "write", path: "plan.md", content: "plain-secret-content-2\n", base: read["sha256"] })).toMatchObject({ ok: true });
      expect(await readFile(join(workspace, "plan.md"), "utf8")).toBe("plain-secret-content-2\n");
      await writeFile(join(workspace, "plan.md"), "plain-secret-content-3\n");
      await until(() => browser.got.some((item) => item.channel === EDITOR_FILE_EVENT_CHANNEL && item.kind === RELAY_KINDS.files));

      // ポートの公開も権限の追加も環境変数も渡さない
      expect(calls).toEqual([FILES_ARGS]);
      const frames = browser.frames.join("\n");
      for (const text of ["plain-secret-content", "plan.md", Buffer.from("plain-secret-content").toString("base64")]) {
        expect(frames).not.toContain(text);
        expect(logged.join("\n")).not.toContain(text);
      }
    }, 20_000);

    it("形の違う要求は、コンテナの中のプログラムへ渡さずに invalid で答える", async () => {
      const input = new PassThrough();
      const browser = await linked({ exec: async () => ({ stream: Duplex.from({ readable: new PassThrough(), writable: input }), kill: () => undefined }) });
      expect(await request(browser, 5, { op: "read", path: "../etc/passwd" })).toEqual({ ok: false, error: "invalid" });
      expect(await request(browser, 6, { op: "write", path: "a.txt", content: "x" })).toEqual({ ok: false, error: "invalid" });
      expect(input.read()).toBeNull();
    });

    it("コンテナの中のプログラムが止まったら、待っている要求に failed を返し、次の要求で打ち直す", async () => {
      const calls: (readonly string[])[] = [];
      let stop: (() => void) | null = null;
      const logged: string[] = [];
      const browser = await linked({
        log: (kind) => logged.push(kind),
        exec: async (args) => {
          calls.push(args);
          const input = new PassThrough();
          const output = new PassThrough();
          // 要求を受けてから止める
          input.once("data", () => (stop = () => output.end()));
          return { stream: Duplex.from({ readable: output, writable: input }), kill: () => undefined };
        },
      });
      browser.endpoint.send({ channel: 7, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify({ op: "find", query: "a" })) });
      await until(() => stop !== null);
      (stop as unknown as () => void)();
      await until(() => browser.got.some((item) => item.channel === 7));
      expect(JSON.parse(new TextDecoder().decode(browser.got.find((item) => item.channel === 7)?.data))).toEqual({ ok: false, error: "failed" });
      expect(logged).toContain("editor_files_failed");
      browser.endpoint.send({ channel: 8, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify({ op: "find", query: "a" })) });
      await until(() => calls.length === 2);
    });
  });
});
