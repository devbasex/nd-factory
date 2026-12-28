import { describe, expect, it } from "vitest";
import { speakerOf, turnHeads } from "../src/screens/local/talk-speaker.tsx";
import type { DisplayUnit } from "../src/transcript/types.ts";

// AI の発言のまとまりの頭と、会話の行の role から決める役（#1963）

const unit = (kind: DisplayUnit["kind"], over: object = {}) => ({ kind, key: "k", at: null, blocks: [], units: [], source: { lines: [] }, ...over }) as unknown as DisplayUnit;

describe("まとまりの頭", () => {
  it("人の発言と命令の後の、最初の AI の行だけを頭にする", () => {
    expect(turnHeads([unit("human"), unit("assistant"), unit("assistant"), unit("command"), unit("assistant")])).toEqual([false, true, false, false, true]);
  });

  it("nd-factory の仕組みが組んだ文は頭にせず、その後の AI の行から新しいまとまりにする", () => {
    expect(turnHeads([unit("assistant"), unit("human", { agent: { origin: null, by: null } }), unit("assistant")])).toEqual([true, false, true]);
  });

  it("ツールの実行だけの行も AI の行に数える", () => {
    expect(turnHeads([unit("human"), unit("tool_group"), unit("assistant")])).toEqual([false, true, false]);
  });

  it("裏の作業の行や会話の区切りは頭にせず、挟んでもまとまりを続ける", () => {
    expect(turnHeads([unit("task_notice"), unit("assistant"), unit("compact"), unit("task_notice"), unit("gap"), unit("assistant")])).toEqual([false, true, false, false, false, false]);
  });
});

describe("会話の役", () => {
  it.each([
    ["organizer", "organizer"],
    ["conductor", "worker"],
    ["butler", "butler"],
    ["constructor", null],
    ["見本の新しい役", null],
  ])("role が %s なら %s", (role, speaker) => {
    expect(speakerOf(role)).toBe(speaker);
  });
});
