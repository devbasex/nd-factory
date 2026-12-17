import { describe, expect, it } from "vitest";
import { awaitsChoice, interruptResponse, terminalAwaitsChoice } from "../src/terminal.ts";

const DIALOG = [" Try the new fullscreen renderer?", "", "   Flicker-free output", "", " ❯ 1. Yes", "   2. Not now", ""].join("\n");
// Claude Code 2.1.349 の、フォルダの信頼の画面
const TRUST = ["──────────", " Accessing workspace:", "", " ❯ No, exit", "   Yes, I trust this folder", "", " enter to confirm · esc to cancel"].join("\n");
const PROMPT = ["───────", "❯ ", "───────", "  auto mode on"].join("\n");

describe("端末が選択画面の答えを待っているか", () => {
  it("番号の付いた選択肢を指していれば、枠の中でも、どの番号でも、待っている", () => {
    expect(awaitsChoice(DIALOG)).toBe(true);
    expect(awaitsChoice("│ Do you want to proceed?\n│   1. Yes\n│ ❯ 2. No")).toBe(true);
  });

  it("番号の無い選択肢でも、決めるキーの案内が続けば、待っている。入力欄の罫線をはさめば、待っていない（#903）", () => {
    expect(awaitsChoice(TRUST)).toBe(true);
    expect(awaitsChoice(`❯ 前の発言\n\n${TRUST}`)).toBe(true);
    expect(awaitsChoice(`❯ 前の発言\n● enter to confirm と出ます\n${PROMPT}`)).toBe(false);
    expect(awaitsChoice(`${PROMPT}\n  enter to view tasks`)).toBe(false);
    expect(awaitsChoice("❯ 前の発言\n\n● 進めます")).toBe(false);
  });

  it("入力欄が出ていれば、その上に番号の並ぶ発言があっても、待っていない", () => {
    expect(awaitsChoice(PROMPT)).toBe(false);
    expect(awaitsChoice(`❯ 1. テストを足す\n  2. 直す\n\n● 進めます\n${PROMPT}`)).toBe(false);
    expect(awaitsChoice("● 手順:\n  1. 直す\n  2. 試す")).toBe(false);
    expect(awaitsChoice("")).toBe(false);
  });

  it("端末を読めなければ、待っているとしない", async () => {
    expect(await terminalAwaitsChoice(async () => ({ code: 0, stdout: DIALOG, stderr: "" }))).toBe(true);
    expect(await terminalAwaitsChoice(async () => ({ code: 1, stdout: DIALOG, stderr: "" }))).toBe(false);
    expect(await terminalAwaitsChoice(async () => Promise.reject(new Error("ETIMEDOUT")))).toBe(false);
  });
});

describe("応答を Esc で止める（#765）", () => {
  const notice = { containerId: "ses_01890a5d-ac96-774b-bcce-0000000000a1", sessionId: "w-org", process: { pid: 4242, started: "900" } };
  const ending = (code: number) => async () => ({ code, stdout: "", stderr: "" });

  it("会話の作業の印とプロセスを渡し、止めた・もう終わっていた・届かなかったを分ける", async () => {
    let given: readonly string[] = [];
    const result = await interruptResponse(async (args) => {
      given = args;
      return { code: 0, stdout: "", stderr: "" };
    }, notice);
    expect(result).toBe("delivered");
    expect(given.slice(-2)).toEqual([`/nd-relay/${notice.containerId}/sessions/w-org.working`, "4242"]);
    expect(await interruptResponse(ending(3), notice)).toBe("failed");
    expect(await interruptResponse(ending(1), notice)).toBeNull();
    expect(await interruptResponse(async () => Promise.reject(new Error("ETIMEDOUT")), notice)).toBeNull();
  });

  it("プロセスの分からない会話には、何も打たない", async () => {
    const { process: _unknown, ...rest } = notice;
    expect(await interruptResponse(async () => Promise.reject(new Error("打った")), rest)).toBeNull();
  });
});
