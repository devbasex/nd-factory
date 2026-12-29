import { PassThrough, Duplex } from "node:stream";
import type { SessionTerminalInstruction } from "@nd-factory/contracts/machine-endpoint";
import { decodeTerminalReply, type TerminalEvent, type TerminalRequest } from "@nd-factory/core/terminal-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockerEndpointError } from "../src/docker-engine.ts";
import { createSessionTerminals, TERMINAL_KEEP_MS } from "../src/session-terminals.ts";
import type { TerminalShell } from "../src/terminal-shell.ts";
import { createLinkWorld, LINK_SIDES, type LinkWorld } from "./fixtures/session-links.ts";

// ターミナルパネルの nd ランタイムの側の判断（docs/nd-factory/terminal-panel.md）。シェルは偽物にする。シェルの出力を読むのが本体でもコンテナの部分でも、
// 同じに動く。本物のコンテナでの通しは session-terminals.integration.test.ts にある

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000051";
const OTHER = "ses_01890a5d-ac96-774b-bcce-000000000052";
const TERMINAL = "trm_01890a5d-ac96-774b-bcce-000000000001";
const instruct = (action: "open" | "close", session_id = SESSION): SessionTerminalInstruction => ({ session_id, terminal_id: TERMINAL, action });
const OPEN: TerminalRequest = { op: "open", terminal_id: TERMINAL, cols: 80, rows: 24 };

type FakeShell = TerminalShell & { readonly out: PassThrough; readonly typed: PassThrough; ends: number };
let shells: FakeShell[];
let logs: string[];
let unlinked: number;

function fakeShell(): FakeShell {
  const out = new PassThrough();
  const typed = new PassThrough();
  const shell: FakeShell = { out, typed, stream: Duplex.from({ readable: out, writable: typed }), ends: 0, resize: async () => undefined, exitCode: async () => 0, end: async () => void (shell.ends += 1) };
  shell.stream.on("error", () => undefined);
  shells.push(shell);
  return shell;
}

let world: LinkWorld;
let openShell: () => Promise<TerminalShell>;
const start = (open: () => Promise<TerminalShell> = async () => fakeShell()) => {
  openShell = open;
  return createSessionTerminals({ links: world.links, log: (kind, fields) => void logs.push(JSON.stringify({ kind, fields })), onUnlinked: () => void (unlinked += 1) });
};

/** 中継の 1 本の代わり。届いた知らせと出力を溜める */
function viewer(terminals: ReturnType<typeof start>, session_id = SESSION) {
  const events: TerminalEvent[] = [];
  const seen = { output: 0, busy: false };
  const link = terminals.connect(
    { session_id, repository: "acme/web" } as Parameters<typeof terminals.connect>[0],
    {
      send: (_channel, data) => {
        const reply = decodeTerminalReply(data);
        if (reply instanceof Uint8Array) seen.output += reply.length;
        else if (reply !== null) events.push(reply);
      },
      busy: () => seen.busy,
    },
  );
  return { events, seen, disconnect: link.disconnect, request: (body: unknown) => link.receive(1, new TextEncoder().encode(JSON.stringify(body))) };
}

describe.each(LINK_SIDES)("シェルの出力を読むのが%s", (side) => {
  beforeEach(async () => {
    world = await createLinkWorld(side, [SESSION, OTHER], { openShell: () => openShell() });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    shells = [];
    logs = [];
    unlinked = 0;
  });
  afterEach(async () => {
    vi.useRealTimers();
    await world.close();
  });

  /** 時計を進めずに、起きる分を起こし切る */
  const settle = async (ms = 0): Promise<void> => {
    for (let i = 0; i < 20; i += 1) {
      await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  describe("ターミナルを開いてよいか", () => {
    it("API が渡していない ID・ほかのセッションの ID・閉じた ID では、シェルを起こさずに断る", async () => {
      const terminals = start();
      const browser = viewer(terminals);
      browser.request(OPEN);
      terminals.accept([instruct("open", OTHER)]);
      browser.request(OPEN);
      terminals.accept([instruct("close", OTHER), instruct("open", OTHER)]);
      viewer(terminals, OTHER).request(OPEN);
      const other = viewer(terminals, OTHER);
      other.request(OPEN);
      await settle();
      expect(browser.events).toEqual([{ event: "refused", reason: "unknown" }, { event: "refused", reason: "unknown" }]);
      expect(other.events).toEqual([{ event: "refused", reason: "ended" }]);
      expect(shells).toHaveLength(0);
    });

    it("形の違う要求と、開く前の入力は断る", async () => {
      const terminals = start();
      terminals.accept([instruct("open")]);
      const browser = viewer(terminals);
      for (const body of [null, { op: "open", terminal_id: TERMINAL, cols: 0, rows: 24 }, { op: "input", data: "ls\r" }]) browser.request(body);
      await settle();
      expect(browser.events).toEqual(Array(3).fill({ event: "refused", reason: "invalid" }));
      expect(shells).toHaveLength(0);
    });

    it("Docker の接続先が UNIX ソケットでなければ理由を返し、直った後は同じ ID で開ける", async () => {
      let fail = true;
      const terminals = start(async () => {
        if (fail) throw new DockerEndpointError();
        return fakeShell();
      });
      terminals.accept([instruct("open")]);
      const browser = viewer(terminals);
      browser.request(OPEN);
      await settle();
      fail = false;
      browser.request(OPEN);
      await settle();
      expect(browser.events).toMatchObject([{ event: "refused", reason: "endpoint" }, { event: "opened", resumed: false }]);
    });
  });

  describe("切れたとき・閉じたとき", () => {
    it("中継が切れても 15 分はシェルを残し、過ぎたら終える。間につなぎ直せば終えない", async () => {
      const terminals = start();
      terminals.accept([instruct("open")]);
      const first = viewer(terminals);
      first.request(OPEN);
      await settle();
      first.disconnect();
      await settle(TERMINAL_KEEP_MS - 1);
      const second = viewer(terminals);
      second.request(OPEN);
      await settle(TERMINAL_KEEP_MS);
      expect(second.events).toMatchObject([{ event: "opened", resumed: true }]);
      expect(shells[0]?.ends).toBe(0);

      second.disconnect();
      await settle(TERMINAL_KEEP_MS);
      expect([shells.length, shells[0]?.ends]).toEqual([1, 1]);
      const third = viewer(terminals);
      third.request(OPEN);
      await settle();
      expect(third.events).toEqual([{ event: "refused", reason: "ended" }]);
    });

    it("中継が切れたら API の指示を読みに行かせ、close を受けたら 15 分を待たずに終える。終えた数と終え損ねた数を知らせる", async () => {
      const terminals = start();
      terminals.accept([instruct("open")]);
      expect(terminals.report()).toEqual({ open: 0, ended: 0, end_failed: 0, ids: [TERMINAL] });
      const browser = viewer(terminals);
      browser.disconnect();
      // ターミナルを開いていない中継（エディターだけ）が切れても、読みに行かない
      expect(unlinked).toBe(0);
      const second = viewer(terminals);
      second.request(OPEN);
      await settle();
      expect(terminals.report()).toEqual({ open: 1, ended: 0, end_failed: 0, ids: [TERMINAL] });
      second.disconnect();
      expect(unlinked).toBe(1);
      shells[0]!.end = async () => {
        shells[0]!.ends += 1;
        throw new Error("終えられない");
      };
      terminals.accept([instruct("close")]);
      await settle();
      expect(shells[0]?.ends).toBe(1);
      expect(terminals.report()).toEqual({ open: 0, ended: 1, end_failed: 1, ids: [] });
    });

    it("ブラウザーが開きに来ない ID は、15 分で開けなくする", async () => {
      const terminals = start();
      terminals.accept([instruct("open")]);
      await settle(TERMINAL_KEEP_MS);
      expect(terminals.report().ids).toEqual([]);
      const browser = viewer(terminals);
      browser.request(OPEN);
      await settle();
      expect([browser.events, shells.length]).toEqual([[{ event: "refused", reason: "ended" }], 0]);
    });

    it("起こしている間に API が閉じさせたら、起きたシェルを残さない", async () => {
      let started = (_shell: TerminalShell): void => undefined;
      const terminals = start(async () => await new Promise((resolve) => (started = resolve)));
      terminals.accept([instruct("open")]);
      const browser = viewer(terminals);
      browser.request(OPEN);
      await settle();
      terminals.accept([instruct("close")]);
      started(fakeShell());
      await settle();
      expect(shells[0]?.ends).toBe(1);
      expect(browser.events).toEqual([{ event: "refused", reason: "ended" }]);
    });

    it("別の接続が同じターミナルを開いたら、前の接続に知らせ、前の接続の入力は受けない", async () => {
      const terminals = start();
      terminals.accept([instruct("open")]);
      const first = viewer(terminals);
      first.request(OPEN);
      await settle();
      const second = viewer(terminals);
      second.request(OPEN);
      await settle();
      first.request({ op: "input", data: "old" });
      second.request({ op: "input", data: "new" });
      await settle();
      expect(first.events.at(-1)).toEqual({ event: "exit", reason: "taken", code: null });
      expect(String(shells[0]?.typed.read())).toBe("new");
    });
  });

  it("相手の受け取りが返らない間は、シェルの出力を読むのを止め、返ったら続ける", async () => {
    const terminals = start();
    terminals.accept([instruct("open")]);
    const browser = viewer(terminals);
    browser.request(OPEN);
    await settle();
    browser.seen.busy = true;
    const chunk = Buffer.alloc(16 * 1024, "y");
    const total = 64 * chunk.length;
    for (let i = 0; i < 64; i += 1) shells[0]?.out.write(chunk);
    await settle();
    expect(browser.seen.output).toBeLessThan(total / 4);
    browser.seen.busy = false;
    for (let i = 0; i < 100 && browser.seen.output < total; i += 1) await settle(10);
    expect(browser.seen.output).toBe(total);
    expect(logs.join("\n")).not.toContain("yyyy");
  });

  it("出力が詰まっていないときの Ctrl+C では、表示を送り直さず、出力をそのまま続ける", async () => {
    const terminals = start();
    terminals.accept([instruct("open")]);
    const browser = viewer(terminals);
    browser.request(OPEN);
    await settle();
    browser.request({ op: "input", data: "\x03" });
    await settle();
    shells[0]?.out.write("^C\r\n$ ");
    await settle();
    expect(browser.events).toHaveLength(1);
    expect(browser.seen.output).toBe("^C\r\n$ ".length);
  });
});
