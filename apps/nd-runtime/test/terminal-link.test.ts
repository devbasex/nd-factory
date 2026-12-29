import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import type { SessionLinkItem, TerminalControl } from "@nd-factory/contracts/runtime-channel/editor";
import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import { afterEach, describe, expect, it } from "vitest";
import type { LinkWork } from "../src/session-jobs/link-streams.ts";
import { openTerminalLink } from "../src/session-jobs/terminal-link.ts";

// ターミナルの大きさの変更を Docker へ送る順（docs/nd-factory/terminal-panel.md の「コンテナの側」）。
// 偽の Docker は、大きさの変更の返事をテストが返すまで待たせ、返したときにその大きさをシェルに当てる

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000061";
const CHANNEL = 1;
const size = (cols: number): TerminalSize => ({ cols, rows: 24 });

let link: LinkWork;
afterEach(async () => await link.close());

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
