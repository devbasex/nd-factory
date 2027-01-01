import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import type { SessionLinkItem, TerminalControl } from "@nd-factory/contracts/runtime-channel/editor";
import { decodeTerminalReply, type TerminalEvent, type TerminalSize } from "@nd-factory/core/terminal-relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkWork } from "../src/session-jobs/link-streams.ts";
import { openTerminalLink } from "../src/session-jobs/terminal-link.ts";

// ターミナルのつなぎのうち、大きさの変更を Docker へ送る順（docs/nd-factory/terminal-panel.md の「コンテナの側」）と、出力が詰まっている間の
// Ctrl+C（同じ文書の「先に溜める出力の上限」）。偽の Docker は、大きさの変更の返事をテストが返すまで待たせ、返したときにその大きさをシェルに当てる

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000061";
const CHANNEL = 1;
const size = (cols: number): TerminalSize => ({ cols, rows: 24 });

let link: LinkWork;
afterEach(async () => {
  vi.restoreAllMocks();
  await link.close();
});

/** 80 桁で開いた、まだ大きさの変更を受けていないターミナル */
async function opened() {
  const items: SessionLinkItem[] = [];
  const waiting: { done: () => void; fail: (error: Error) => void }[] = [];
  const sent: TerminalSize[] = [];
  let shellSize = size(80);
  const operate = async (operation: DockerOperation): Promise<unknown> => {
    switch (operation.name) {
      case "session_terminal_open":
        return { stream_id: 1 };
      case "session_stream_read":
        return await new Promise(() => undefined);
      case "session_terminal_resize": {
        const next = { cols: operation.cols, rows: operation.rows };
        sent.push(next);
        await new Promise<void>((done, fail) => waiting.push({ done, fail }));
        shellSize = next;
        return null;
      }
      default:
        return null;
    }
  };
  link = await openTerminalLink(operate, { kind: "terminal", session_id: SESSION, folder: "/workspace", ...size(80) }, {
    push: (item) => void items.push(item),
    busy: () => false,
    discard: () => undefined,
    end: () => undefined,
  });
  const settled = async (): Promise<void> => await new Promise((resolve) => setImmediate(resolve));
  return {
    sent,
    shellSize: () => shellSize,
    notes: () => items.flatMap(({ note }) => note ?? []),
    resize: (cols: number): void => {
      const control: TerminalControl = { op: "resize", ...size(cols) };
      link.receive({ channel: CHANNEL, data: Buffer.from(JSON.stringify(control)).toString("base64") });
    },
    /** 返事を待たせている変更のうち、最も新しいものから答える。無くなるまで続ける */
    answerNewestFirst: async (): Promise<void> => {
      for (let one = waiting.pop(); one !== undefined; one = waiting.pop()) {
        one.done();
        await settled();
      }
    },
    failOldest: async (): Promise<void> => {
      waiting.shift()?.fail(new Error("refused"));
      await settled();
    },
  };
}

describe("ターミナルの大きさの変更", () => {
  it("前の変更の返事が遅れている間に次の変更を受けても、最後に受けた大きさがシェルに残る", async () => {
    const at = await opened();
    at.resize(100);
    at.resize(120);
    await at.answerNewestFirst();
    expect(at.shellSize()).toEqual(size(120));
  });

  it("返事を待つ間に続けて変えると、途中の大きさを省き、最後の大きさを送る", async () => {
    const at = await opened();
    for (const cols of [100, 110, 120, 130]) at.resize(cols);
    await at.answerNewestFirst();
    expect(at.sent).toEqual([size(100), size(130)]);
  });

  it("変更が 1 回失敗しても、失敗を知らせ、待っていた変更とその後の変更を送る", async () => {
    const at = await opened();
    at.resize(100);
    at.resize(120);
    await at.failOldest();
    await at.answerNewestFirst();
    expect(at.notes()).toEqual(["resize_failed"]);
    expect(at.shellSize()).toEqual(size(120));

    at.resize(140);
    await at.answerNewestFirst();
    expect(at.shellSize()).toEqual(size(140));
  });
});

describe("出力が詰まっている間の Ctrl+C", () => {
  // 1 件を書くのにかかる時間だけ、溜まった出力を描き終えるのが遅れる。秒は PC の混み具合で変わるので、書いた件数で見る
  it("端末の並びとして読めない出力が溜まっていても、診断を 1 件も書かずに描き切り、入力待ちの表示を送る", async () => {
    const diagnostics = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unreadable = Buffer.from("\x7f\x1b[é".repeat(4_000));
    const output = [...Array.from({ length: 8 }, () => unreadable), Buffer.from("\x1b[0m\r\nready$ ")];
    const events: TerminalEvent[] = [];
    const operate = async (operation: DockerOperation): Promise<unknown> => {
      if (operation.name === "session_terminal_open") return { stream_id: 1 };
      if (operation.name !== "session_stream_read") return null;
      const chunk = output.shift();
      return chunk === undefined ? await new Promise(() => undefined) : { data: chunk.toString("base64") };
    };
    link = await openTerminalLink(operate, { kind: "terminal", session_id: SESSION, folder: "/workspace", ...size(80) }, {
      push: ({ data }) => {
        const reply = decodeTerminalReply(Buffer.from(data, "base64"));
        if (reply !== null && !(reply instanceof Uint8Array)) events.push(reply);
      },
      busy: () => true,
      discard: () => undefined,
      end: () => undefined,
    });
    const send = (control: TerminalControl): void => link.receive({ channel: CHANNEL, data: Buffer.from(JSON.stringify(control)).toString("base64") });
    send({ op: "attach", resumed: false, ...size(80) });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    send({ op: "input", data: "\x03" });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ event: "opened", resumed: true, screen: expect.stringContaining("ready$") }), 10_000);
    expect(diagnostics).not.toHaveBeenCalled();
  });
});
