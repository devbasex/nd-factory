import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { EDITOR_FILE_EVENT_CHANNEL } from "@nd-factory/core/editor-files";
import type { SessionEditorInstruction } from "@nd-factory/contracts/machine-endpoint";
import { createRelayEndpoint, decodeHttp, EDITOR_TICKET_HEADER, encodeHttp, RELAY_KINDS, RELAY_LIMITS, RELAY_MAX_FRAME_BYTES, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { CommandRunner } from "../src/command.ts";
import { createEditorLinks, editorExecArgs, editorFilesArgs, type EditorLinkDeps, type EditorLinks, organizerStates, responseFits } from "../src/editor.ts";
import { editorFilesCommand } from "../src/editor-files.ts";

// nd ランタイムが中継へつなぎ、VS Code の接続と HTTP の要求を code-server へ運ぶこと（session-editor.md の「開くまでの流れ」「中継の運び方」「切るとき」「AI が編集しているファイル」）。
// 偽の code-server は UNIX ソケットで HTTP と WebSocket を受け、docker exec -i の代わりにそのソケットへつなぐ。
// 偽の中継は、nd ランタイムの接続を ws で受け、通の中身を開かずに、ブラウザーの側（運び方の片端）との間で、届く順を入れ替えながら渡す

const TICKET = "T".repeat(43);
const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000051";
const EDITOR = "edt_01890a5d-ac96-774b-bcce-000000000001";
const FIVE_MB = 5 * 1024 * 1024;
/** 分けて運ぶのを確かめるファイル。縮めても小さくならない中身（xorshift32）で、32 KB の 6 通ぶん（base64 にすると 32,000 字の通 9 通ほどに分かれる） */
const BIG_FILE = (() => {
  const data = Buffer.alloc(6 * RELAY_MAX_FRAME_BYTES);
  let state = 7;
  for (let i = 0; i < data.length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    data[i] = state & 0xff;
  }
  return data;
})();

let root: string;
let codeServer: Server;
let socketPath: string;
let relay: WebSocketServer;
let relayUrl: string;
let links: EditorLinks | null;
const execs: { args: readonly string[]; socket: Socket }[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-editor-links-"));
  socketPath = join(root, "editor.sock");
  // 偽の code-server: /big は BIG_FILE、ほかの HTTP は要求の method・path・本文を返す。WebSocket は受けた通をそのまま返す
  codeServer = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => {
      if (req.url === "/big") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(BIG_FILE);
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "x-origin": String(req.headers.origin ?? "") });
      res.end(JSON.stringify({ method: req.method, url: req.url, body: Buffer.concat(parts).toString("utf8"), host: req.headers.host }));
    });
  });
  const vscode = new WebSocketServer({ noServer: true });
  codeServer.on("upgrade", (req: IncomingMessage, socket, head) => vscode.handleUpgrade(req, socket, head, (ws) => ws.on("message", (data, binary) => ws.send(data, { binary }))));
  await new Promise<void>((resolve) => codeServer.listen(socketPath, resolve));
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
  codeServer.closeAllConnections();
  await new Promise((resolve) => codeServer.close(resolve));
  await rm(root, { recursive: true, force: true });
});

type Browser = {
  readonly endpoint: RelayEndpoint;
  readonly got: RelayItem[];
  /** 中継が受けた nd ランタイムの接続の頭 */
  readonly upgrade: IncomingMessage;
  readonly frames: string[];
  readonly runtime: WebSocket;
};

/** 偽の中継で nd ランタイムの接続を受け、ブラウザーの側の片端と結ぶ。通は 0〜4 ミリ秒の遅れをばらばらに足して、届く順を入れ替える */
async function browserSide(): Promise<Browser> {
  const [runtime, upgrade] = await new Promise<[WebSocket, IncomingMessage]>((resolve) => relay.once("connection", (ws, req) => resolve([ws, req])));
  const got: RelayItem[] = [];
  const frames: string[] = [];
  const later = (run: () => void): void => void setTimeout(run, Math.floor(Math.random() * 5));
  const endpoint = await createRelayEndpoint("browser", { send: (text) => later(() => runtime.readyState === WebSocket.OPEN && runtime.send(text)) }, (items) => got.push(...items), { retransmitMs: 200 });
  runtime.on("message", (data: Buffer) => {
    const text = data.toString("utf8");
    frames.push(text);
    later(() => void endpoint.receive(text));
  });
  endpoint.start();
  return { endpoint, got, upgrade, frames, runtime };
}

function start(over: { docker?: CommandRunner; log?: (kind: string, fields?: Record<string, unknown>) => void; exec?: EditorLinkDeps["exec"] } = {}): EditorLinks {
  links = createEditorLinks({
    exec:
      over.exec ??
      (async (args) => {
        const socket = connect(socketPath);
        execs.push({ args, socket });
        return { stream: socket, kill: () => socket.destroy() };
      }),
    docker: over.docker ?? (async () => ({ code: 0, stdout: "", stderr: "" })),
    container: (sessionId) => `nd-${sessionId}`,
    log: over.log ?? (() => undefined),
    relayOptions: { retransmitMs: 200 },
  });
  return links;
}

const instruction = (): SessionEditorInstruction => ({ session_id: SESSION, editor_id: EDITOR, repository: "acme/web", relay_url: relayUrl, ticket: TICKET }) as SessionEditorInstruction;

async function linked(over: Parameters<typeof start>[0] = {}): Promise<Browser> {
  const waiting = browserSide();
  start(over).accept([instruction()]);
  return await waiting;
}

const until = (done: () => boolean): Promise<void> => vi.waitFor(() => expect(done()).toBe(true), { timeout: 10_000, interval: 5 });

async function http(browser: Browser, channel: number, head: { method: string; path: string; headers?: Record<string, string> }, body = ""): Promise<{ head: Record<string, unknown>; body: Uint8Array }> {
  browser.endpoint.send({ channel, kind: RELAY_KINDS.httpRequest, data: encodeHttp({ headers: {}, ...head }, new TextEncoder().encode(body)) });
  await until(() => browser.got.some((item) => item.channel === channel && item.kind === RELAY_KINDS.httpResponse));
  const item = browser.got.find((one) => one.channel === channel && one.kind === RELAY_KINDS.httpResponse);
  return decodeHttp(item?.data ?? new Uint8Array());
}

describe("中継へのつなぎ", () => {
  it("チケットはヘッダーだけに載せ、URL にも Origin にも出さない", async () => {
    const browser = await linked();
    expect(browser.upgrade.headers[EDITOR_TICKET_HEADER]).toBe(TICKET);
    expect(browser.upgrade.headers.origin).toBeUndefined();
    expect(browser.upgrade.url).toBe("/acme-test-ws");
    expect(browser.upgrade.url).not.toContain(TICKET);
  });

  it("HTTP の要求を、要求ごとの docker exec の上で code-server へ運び、応答を返す。中継に流れるのは暗号文だけ", async () => {
    const browser = await linked();
    const { head, body } = await http(browser, 1, { method: "POST", path: "/stable-1/static/x.js?v=1", headers: { origin: "https://editor.example.com", cookie: "a=b" } }, "secret-body-text");
    expect(head).toMatchObject({ status: 200 });
    // ブラウザーの Origin と Cookie は渡さず、Host は localhost にする
    expect(JSON.parse(new TextDecoder().decode(body))).toEqual({ method: "POST", url: "/stable-1/static/x.js?v=1", body: "secret-body-text", host: "localhost" });
    expect(execs.map((one) => one.args)).toEqual([editorExecArgs(`nd-${SESSION}`, "acme/web")]);
    expect(browser.frames.join("\n")).not.toContain("secret-body-text");
    expect(browser.frames.join("\n")).not.toContain("stable-1");
  });

  it("32 KB を超えるファイルは 32 KB 以下の通に分けて運ばれ、届く順が入れ替わっても元のとおりに並べ直される", async () => {
    const browser = await linked();
    const { head, body } = await http(browser, 7, { method: "GET", path: "/big" });
    expect(head).toMatchObject({ status: 200 });
    expect(Buffer.from(body).equals(BIG_FILE)).toBe(true);
    // 縮めても小さくならないので、元の大きさを 32,000 字で割った数より多くの通に分かれる
    const dataFrames = browser.frames.filter((frame) => frame.startsWith("d"));
    expect(dataFrames.length).toBeGreaterThanOrEqual(Math.ceil(BIG_FILE.length / RELAY_LIMITS.chunkChars));
    for (const frame of browser.frames) expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(RELAY_MAX_FRAME_BYTES);
  });

  it("code-server の応答は 5 MB のファイルも運び、包みの上限を超える大きさは運ばない", () => {
    expect(responseFits(FIVE_MB)).toBe(true);
    expect(responseFits(RELAY_LIMITS.maxPacketBytes)).toBe(true);
    expect(responseFits(RELAY_LIMITS.maxPacketBytes + 1)).toBe(false);
  });

  it("VS Code の WebSocket を接続ごとの docker exec の上で開き、32 KB を超える通も文字と バイナリーのまま運ぶ", async () => {
    const browser = await linked();
    browser.endpoint.send({ channel: 3, kind: RELAY_KINDS.open, data: new TextEncoder().encode("/?reconnectionToken=r&skipWebSocketFrames=false") });
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    browser.endpoint.send({ channel: 3, kind: RELAY_KINDS.text, data: new TextEncoder().encode("hello") });
    browser.endpoint.send({ channel: 3, kind: RELAY_KINDS.binary, data: big });
    await until(() => browser.got.filter((item) => item.channel === 3).length >= 2);
    const [text, binary] = browser.got.filter((item) => item.channel === 3);
    expect(text).toMatchObject({ kind: RELAY_KINDS.text });
    expect(new TextDecoder().decode(text?.data)).toBe("hello");
    expect(binary?.kind).toBe(RELAY_KINDS.binary);
    expect(binary?.data).toEqual(big);
    expect(execs).toHaveLength(1);
    // 閉じると、その接続の docker exec を止める
    browser.endpoint.send({ channel: 3, kind: RELAY_KINDS.close, data: new Uint8Array() });
    await until(() => execs[0]?.socket.destroyed === true);
  });

  it("中継が nd ランタイムの接続を切ると、そのエディターの docker exec をすべて止める", async () => {
    const browser = await linked();
    browser.endpoint.send({ channel: 1, kind: RELAY_KINDS.open, data: new TextEncoder().encode("/") });
    browser.endpoint.send({ channel: 2, kind: RELAY_KINDS.open, data: new TextEncoder().encode("/") });
    await until(() => execs.length === 2 && execs.every((one) => one.socket.readyState === "open"));
    expect(links?.size()).toBe(1);
    browser.runtime.close();
    await until(() => execs.every((one) => one.socket.destroyed));
    await until(() => links?.size() === 0);
  });

  it("中継に断られたら（期限の切れた・使い終えたチケット）、つながずに忘れる。ログにはチケットを書かない", async () => {
    relay.removeAllListeners("connection");
    relay.options.verifyClient = (_info: unknown, done: (ok: boolean, code?: number) => void) => done(false, 401);
    const logs: unknown[] = [];
    start({ log: (kind, fields) => logs.push([kind, fields]) }).accept([instruction()]);
    await until(() => logs.some((one) => (one as [string])[0] === "editor_refused"));
    await until(() => links?.size() === 0);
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

  it("運び方に合わない path の接続は開かず、docker exec も打たない", async () => {
    const browser = await linked();
    browser.endpoint.send({ channel: 9, kind: RELAY_KINDS.open, data: new TextEncoder().encode("//evil.example.com/") });
    await until(() => browser.got.some((item) => item.channel === 9 && item.kind === RELAY_KINDS.close));
    expect(execs).toEqual([]);
  });
});

describe("ファイルの行を開く", () => {
  const openFile = async (browser: Browser, channel: number, target: unknown): Promise<{ status: unknown; body: string }> => {
    browser.endpoint.send({ channel, kind: RELAY_KINDS.openFile, data: new TextEncoder().encode(JSON.stringify(target)) });
    await until(() => browser.got.some((item) => item.channel === channel && item.kind === RELAY_KINDS.httpResponse));
    const { head, body } = decodeHttp(browser.got.find((item) => item.channel === channel && item.kind === RELAY_KINDS.httpResponse)?.data ?? new Uint8Array());
    return { status: head["status"], body: new TextDecoder().decode(body) };
  };

  it("そのセッションのコンテナで手順を打ち、開いた作業場所を返す。開くファイルは中継に暗号文でだけ流れる", async () => {
    const calls: (readonly string[])[] = [];
    const browser = await linked({
      docker: async (args) => {
        calls.push(args);
        return { code: 0, stdout: "worktree\n", stderr: "" };
      },
    });
    expect(await openFile(browser, 3, { path: "src/invoice/list.ts", line: 42, issue: 682 })).toEqual({ status: 200, body: JSON.stringify({ place: "worktree" }) });
    expect(calls.find((args) => args.includes("editor-open"))).toEqual(["exec", `nd-${SESSION}`, "bash", "/opt/nd-session/session.sh", "editor-open", "acme/web", "src/invoice/list.ts", "42", "682"]);
    expect(await openFile(browser, 5, { path: "README.md", line: 1, issue: null })).toEqual({ status: 200, body: JSON.stringify({ place: "worktree" }) });
    expect(calls.at(-1)).toEqual(["exec", `nd-${SESSION}`, "bash", "/opt/nd-session/session.sh", "editor-open", "acme/web", "README.md", "1"]);
    for (const frame of browser.frames) expect(frame).not.toMatch(/invoice|README/);
  });

  it("作業場所の外を指す値は打たずに断り、手順が失敗したら 502 で返して理由のコードだけをログに残す", async () => {
    const calls: (readonly string[])[] = [];
    const logged: unknown[] = [];
    const browser = await linked({
      docker: async (args) => {
        calls.push(args);
        return args.includes("editor-open") ? { code: 24, stdout: "", stderr: "開いている VS Code が見つかりません" } : { code: 0, stdout: "", stderr: "" };
      },
      log: (kind, fields) => logged.push([kind, fields]),
    });
    expect((await openFile(browser, 3, { path: "../etc/passwd", line: 1, issue: null })).status).toBe(400);
    expect(calls.some((args) => args.includes("editor-open"))).toBe(false);
    expect((await openFile(browser, 5, { path: "a.ts", line: 1, issue: null })).status).toBe(502);
    expect(logged).toContainEqual(["editor_open_failed", { reason: "exit_24" }]);
    expect(JSON.stringify(logged)).not.toContain("a.ts");
  });
});

describe("会話の状態に合わせた読むだけの切り替え", () => {
  it("つないでいるセッションの会話が作業中になると読むだけにし、指示待ち・要対応に戻ると編集できるようにする。変わらなければ打たない", async () => {
    const calls: string[][] = [];
    const docker: CommandRunner = async (args) => {
      calls.push([...args]);
      return { code: 0, stdout: "", stderr: "" };
    };
    await linked({ docker });
    links?.follow(new Map([[SESSION, "working"]]));
    await until(() => calls.length === 1);
    links?.follow(new Map([[SESSION, "working"]]));
    links?.follow(new Map([[SESSION, "waiting"]]));
    await until(() => calls.length === 2);
    links?.follow(new Map([[SESSION, "asking"]]));
    links?.follow(new Map([[SESSION, "working"]]));
    await until(() => calls.length === 3);
    expect(calls.map((args) => args.slice(-2))).toEqual([
      ["editor-readonly", "on"],
      ["editor-readonly", "off"],
      ["editor-readonly", "on"],
    ]);
    expect(calls[0]?.slice(0, 2)).toEqual(["exec", `nd-${SESSION}`]);
  });

  it("エディターを開いていないセッションには打たず、開いたときに知っている状態を合わせる", async () => {
    const calls: string[][] = [];
    const docker: CommandRunner = async (args) => {
      calls.push([...args]);
      return { code: 0, stdout: "", stderr: "" };
    };
    const waiting = browserSide();
    const started = start({ docker });
    started.follow(new Map([[SESSION, "working"]]));
    expect(calls).toEqual([]);
    started.accept([instruction()]);
    await waiting;
    await until(() => calls.length === 1);
    expect(calls[0]?.slice(-2)).toEqual(["editor-readonly", "on"]);
  });

  it("セッションのコンテナの、人の話す会話のうち最後に始まったものの状態を使う", () => {
    const at = (iso: string) => `2026-12-18T0${iso}:00:00.000Z`;
    expect(
      organizerStates([
        { container_id: SESSION, role: "organizer", started_at: at("1"), state: { kind: "ended" } },
        { container_id: SESSION, role: "organizer", started_at: at("2"), state: { kind: "working" } },
        { container_id: SESSION, role: "worker", started_at: at("3"), state: { kind: "waiting" } },
        { container_id: "abc123", role: "organizer", started_at: at("3"), state: { kind: "working" } },
      ]),
    ).toEqual(new Map([[SESSION, "working"]]));
  });
});

describe("ファイルの操作", () => {
  /** コンテナの中の editor-files を、docker exec -i の代わりにこの場で動かす。打った回数と引数を残す */
  const inProcess = (workspace: string, calls: (readonly string[])[]): EditorLinkDeps["exec"] => async (args) => {
    calls.push(args);
    const input = new PassThrough();
    const output = new PassThrough();
    void editorFilesCommand(workspace, input, output);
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

    expect(calls).toEqual([editorFilesArgs(`nd-${SESSION}`, "acme/web")]);
    const frames = browser.frames.join("\n");
    for (const text of ["plain-secret-content", "plan.md", Buffer.from("plain-secret-content").toString("base64")]) {
      expect(frames).not.toContain(text);
      expect(logged.join("\n")).not.toContain(text);
    }
  }, 20_000);

  it("形の違う要求は、コンテナの中のプログラムを打たずに invalid で答える", async () => {
    const calls: (readonly string[])[] = [];
    const browser = await linked({ exec: inProcess(root, calls) });
    expect(await request(browser, 5, { op: "read", path: "../etc/passwd" })).toEqual({ ok: false, error: "invalid" });
    expect(await request(browser, 6, { op: "write", path: "a.txt", content: "x" })).toEqual({ ok: false, error: "invalid" });
    expect(calls).toEqual([]);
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
        stop = () => output.end();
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
