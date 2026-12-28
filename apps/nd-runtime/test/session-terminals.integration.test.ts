import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { SessionEditorInstruction, SessionTerminalInstruction } from "@nd-factory/contracts/machine-endpoint";
import { createRelayEndpoint, RELAY_KINDS, type RelayEndpoint } from "@nd-factory/core/editor-relay";
import { decodeTerminalReply, type TerminalEvent, type TerminalRequest } from "@nd-factory/core/terminal-relay";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { createCommandRunner } from "../src/command.ts";
import { createEditorLinks, type EditorLinks } from "../src/editor.ts";
import { createSessionTerminals, type SessionTerminals } from "../src/session-terminals.ts";
import { sessionNames } from "../src/session-containers.ts";
import { openTerminalShell } from "../src/terminal-shell.ts";
import { createLinkWorld, type LinkWorld } from "./fixtures/session-links.ts";
import { MACHINE_ID } from "./support.ts";

// ターミナルパネルの通し（docs/nd-factory/terminal-panel.md。#2046）。本物のコンテナ（--cap-drop ALL・no-new-privileges）で、本物の nd ランタイムのつなぎ
// （createEditorLinks と createSessionTerminals）が Docker の API でシェルを開き、中継の 1 本で入出力を運ぶ。中継は、通の中身を開かずに渡す偽を置く。
// イメージは ND_SESSION_IMAGE（無ければ bash・procps の入った node:bookworm）。打つには Docker（接続先は UNIX ソケット）が要る

const IMAGE = process.env["ND_SESSION_IMAGE"] ?? "public.ecr.aws/docker/library/node:bookworm";
const SESSION = `ses_00000000-0000-7000-8000-${randomBytes(6).toString("hex")}`;
const CONTAINER = sessionNames(SESSION, MACHINE_ID).container;
const terminalId = (n: number): string => `trm_00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const instruct = (n: number, action: "open" | "close"): SessionTerminalInstruction => ({ session_id: SESSION, terminal_id: terminalId(n), action });

function docker(...args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) throw new Error(`docker ${args[0] ?? ""} が失敗した: ${result.stderr}`);
  return result.stdout;
}
/** コンテナの中で、引数の文がこの文字と同じプロセス（終わって引き取りを待つものを除く）があるか */
const running = (command: string): boolean => docker("exec", CONTAINER, "ps", "-eo", "stat=,args=").split("\n").some((line) => !line.startsWith("Z") && line.replace(/^\S+\s+/, "") === command);

const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 20_000, interval: 50 });

describe("ターミナルパネルの通し", () => {
  let relay: WebSocketServer;
  let world: LinkWorld;
  let links: EditorLinks;
  let terminals: SessionTerminals;
  const frames: string[] = [];
  const logged: string[] = [];
  let editors = 0;

  type Browser = {
    request(channel: number, body: TerminalRequest): void;
    events(channel: number): TerminalEvent[];
    output(channel: number): string;
    cut(): void;
  };

  /** セッションの中継を 1 本つなぎ、ブラウザーの側を返す */
  async function connect(): Promise<Browser> {
    const accepted = new Promise<[WebSocket, IncomingMessage]>((resolve) => relay.once("connection", (ws, req) => resolve([ws, req])));
    editors += 1;
    const relayUrl = `ws://127.0.0.1:${(relay.address() as { port: number }).port}/acme-test-ws`;
    links.accept([{ session_id: SESSION, editor_id: `edt_00000000-0000-7000-8000-${String(editors).padStart(12, "0")}`, repository: "acme/demo", relay_url: relayUrl, ticket: "T".repeat(43) } as SessionEditorInstruction]);
    const [ws] = await accepted;
    const events = new Map<number, TerminalEvent[]>();
    const output = new Map<number, Buffer[]>();
    const push = <T>(map: Map<number, T[]>, channel: number, value: T): void => void map.set(channel, [...(map.get(channel) ?? []), value]);
    const endpoint: RelayEndpoint = await createRelayEndpoint("browser", { send: (text) => (frames.push(text), ws.send(text)) }, (items) => {
      for (const { channel, data } of items) {
        const reply = decodeTerminalReply(data);
        if (reply instanceof Uint8Array) push(output, channel, Buffer.from(reply));
        else if (reply !== null) push(events, channel, reply);
      }
    });
    ws.on("message", (data: Buffer) => {
      frames.push(data.toString("utf8"));
      void endpoint.receive(data.toString("utf8"));
    });
    endpoint.start();
    return {
      request: (channel, body) => endpoint.send({ channel, kind: RELAY_KINDS.terminal, data: new TextEncoder().encode(JSON.stringify(body)) }),
      events: (channel) => events.get(channel) ?? [],
      output: (channel) => Buffer.concat(output.get(channel) ?? []).toString("utf8"),
      cut: () => {
        endpoint.close();
        ws.close();
      },
    };
  }

  /** API が渡した ID を開き、開けるまで待つ */
  async function open(browser: Browser, n: number): Promise<TerminalEvent | undefined> {
    browser.request(n, { op: "open", terminal_id: terminalId(n), cols: 80, rows: 24 });
    await until(() => expect(browser.events(n)).not.toHaveLength(0));
    return browser.events(n)[0];
  }
  const type = (browser: Browser, n: number, text: string): void => browser.request(n, { op: "input", data: `${text}\r` });

  beforeAll(async () => {
    docker("run", "-d", "--name", CONTAINER, "--label", `dev.nd-factory.machine=${MACHINE_ID}`, "--label", "dev.nd-factory.role=session", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "node", "--tmpfs", "/work:exec,uid=1000,gid=1000", "--entrypoint", "sleep", IMAGE, "infinity");
    docker("exec", CONTAINER, "mkdir", "-p", "/work/demo");
    relay = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => relay.on("listening", resolve));
    const log = (kind: string, fields?: Record<string, unknown>): void => void logged.push(JSON.stringify({ kind, fields }));
    const runner = createCommandRunner("docker");
    // シェルの出力は、nd ランタイムのコンテナの部分が読む。本体の中の同じ実装は session-terminals.test.ts が確かめる
    world = await createLinkWorld("コンテナの部分", [], { docker: runner, openShell: openTerminalShell });
    terminals = createSessionTerminals({ onUnlinked: () => undefined, links: world.links, log });
    links = createEditorLinks({
      links: world.links,
      omitted: async () => ({ ok: false, error: "not_found" }),
      terminals,
      log,
    });
  }, 300_000);

  afterAll(async () => {
    terminals?.closeAll();
    links?.closeAll();
    await world?.close();
    if (relay !== undefined) await new Promise((resolve) => relay.close(resolve));
    spawnSync("docker", ["rm", "-f", CONTAINER]);
  });

  it("開く・打つ・大きさを変える・切れてから続きを使うことができ、打った文字と出力は中継とログに平文で出ない", async () => {
    terminals.accept([instruct(1, "open")]);
    const first = await connect();
    expect(await open(first, 1)).toMatchObject({ event: "opened", resumed: false });

    // 会話と同じ利用者（root でない）・作業フォルダーで動き、打った式の結果が返る
    type(first, 1, 'echo "at=$(pwd) uid=$(id -u) sum=$((40 + 2)) lang=$LANG"; stty size');
    await until(() => expect(first.output(1)).toContain("at=/work/demo uid=1000 sum=42 lang=C.UTF-8\r\n24 80\r\n"));
    first.request(1, { op: "resize", cols: 101, rows: 31 });
    await until(() => {
      type(first, 1, "stty size");
      expect(first.output(1)).toContain("31 101\r\n");
    });

    // 切れている間も動き続け、つなぎ直すと、前の表示と切れている間の出力から続く
    const secret = `leak-${randomBytes(6).toString("hex")}`;
    type(first, 1, `kept=${secret}; while [ ! -e /work/go ]; do sleep 0.1; done; echo "while-away $((6 * 7))"`);
    await until(() => expect(first.output(1)).toContain(secret));
    first.cut();
    await until(() => expect(links.size()).toBe(0));
    docker("exec", CONTAINER, "touch", "/work/go");

    const second = await connect();
    await until(() => {
      // 出力が見えない端末に届くまで、続きを開き直して表示を見る
      second.request(1, { op: "open", terminal_id: terminalId(1), cols: 101, rows: 31 });
      expect(second.events(1).at(-1)).toMatchObject({ event: "opened", resumed: true, screen: expect.stringContaining("while-away 42") });
    });
    expect(second.events(1).at(-1)).toMatchObject({ screen: expect.stringContaining("sum=42") });
    type(second, 1, 'echo "again-${#kept}"');
    await until(() => expect(second.output(1)).toContain(`again-${secret.length}\r\n`));

    expect(frames.length).toBeGreaterThan(0);
    for (const plain of [secret, Buffer.from(secret).toString("base64").slice(0, 12), "sum=42", "while-away"]) {
      expect(frames.join("\n")).not.toContain(plain);
      expect(logged.join("\n")).not.toContain(plain);
    }
    second.cut();
  });

  it("閉じるとシェルと子のプロセスも終わり、ほかのターミナルとコンテナの元からのプロセスは続く", async () => {
    terminals.accept([instruct(2, "open"), instruct(3, "open")]);
    const browser = await connect();
    await open(browser, 2);
    await open(browser, 3);
    // 表の子・裏の子・SIGHUP を無視する子
    type(browser, 2, "sleep 7001 & nohup sleep 7002 >/dev/null 2>&1 & sleep 7003");
    type(browser, 3, "sleep 7004");
    await until(() => expect([7001, 7002, 7003, 7004].map((n) => running(`sleep ${n}`))).toEqual([true, true, true, true]));

    browser.request(2, { op: "close" });
    await until(() => expect(browser.events(2).at(-1)).toEqual({ event: "exit", reason: "closed", code: null }));
    await until(() => expect([7001, 7002, 7003].map((n) => running(`sleep ${n}`))).toEqual([false, false, false]));
    expect(running("sleep 7004")).toBe(true);
    expect(running("sleep infinity")).toBe(true);

    // API の指示（守りのために切る）でも、すぐ終える
    terminals.accept([instruct(3, "close")]);
    await until(() => expect(running("sleep 7004")).toBe(false));
    expect(logged.join("\n")).not.toContain("terminal_end_failed");
    browser.cut();
  });

  it("控えた PID を別のセッションが使っていたら（始まった時刻が違う）、終えない", async () => {
    // 番号の使い回しは起こせないので、別のセッションの番号と、違う時刻の組を控えさせる
    docker("exec", "-d", CONTAINER, "setsid", "sleep", "7005");
    await until(() => expect(running("sleep 7005")).toBe(true));
    const pid = docker("exec", CONTAINER, "pgrep", "-f", "^sleep 7005$").trim();
    const runner = createCommandRunner("docker");
    const shell = await openTerminalShell(
      async (args, opts) => await runner(args[0] === "exec" ? [...args.slice(0, -2), pid, args.at(-1) ?? ""] : args, opts),
      CONTAINER,
      "/work/demo",
      { cols: 80, rows: 24 },
    );
    await shell.end();
    shell.stream.destroy();
    expect(running("sleep 7005")).toBe(true);
  });

  it("シェルが exit で終わると終了コードを知らせ、同じ ID では開き直せない", async () => {
    terminals.accept([instruct(4, "open")]);
    const browser = await connect();
    await open(browser, 4);
    type(browser, 4, "exit 3");
    await until(() => expect(browser.events(4).at(-1)).toEqual({ event: "exit", reason: "exited", code: 3 }));
    browser.request(4, { op: "open", terminal_id: terminalId(4), cols: 80, rows: 24 });
    await until(() => expect(browser.events(4).at(-1)).toEqual({ event: "refused", reason: "ended" }));
    browser.cut();
  });
});
