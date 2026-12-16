import { describe, expect, it } from "vitest";
import { awaitsChoice, terminalAwaitsChoice } from "../src/terminal.ts";

const DIALOG = [" Try the new fullscreen renderer?", "", "   Flicker-free output", "", " ❯ 1. Yes", "   2. Not now", ""].join("\n");
const PROMPT = ["───────", "❯ ", "───────", "  auto mode on"].join("\n");

describe("端末が選択画面の答えを待っているか", () => {
  it("番号の付いた選択肢を指していれば、枠の中でも、どの番号でも、待っている", () => {
    expect(awaitsChoice(DIALOG)).toBe(true);
    expect(awaitsChoice("│ Do you want to proceed?\n│   1. Yes\n│ ❯ 2. No")).toBe(true);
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
