import { describe, expect, it } from "vitest";
import { RequirementsFileError } from "../src/requirements-body.ts";
import { readRequirementsFile, writeRequirementsFile, type RequirementsFile } from "../src/requirements-file.ts";

// requirements.md の読み書き（docs/nd-factory/onboarding.md の「途中の状態を残す」）

const HEADINGS = { what: "作るもの", usage: "遊び方", first: "最初に作る範囲", later: "後で足すもの" };

const file: RequirementsFile = {
  meta: {
    scenario: "browser-game",
    version: 1,
    state: "asking",
    answers: { play: { text: "よける", option: "dodge", ai: false }, look: { text: "動物", option: "animal", ai: true }, goal: { text: "ねこが屋根を走る: 1 分", ai: false } },
    probes: [{ viewpoint: "gap", question: "ぶつかった後は、どう続けますか", text: "点数を見せて「もう一度」を出す", ai: false }],
  },
  body: { what: "上から落ちる岩をよけるゲーム\nねこが主役", usage: "ぶつかるまで続ける", first: ["主役が動き、ぶつかると終わる", "URL を開くと遊べる"], later: ["音を付ける"] },
};

describe("requirements.md", () => {
  it("書いて読むと同じに戻る", () => {
    const text = writeRequirementsFile(file, HEADINGS);
    expect(readRequirementsFile(text)).toEqual(file);
  });

  it("本文は 4 つの見出しを順に持ち、範囲は 1 行に 1 つ", () => {
    const text = writeRequirementsFile(file, HEADINGS);
    expect(text.startsWith("---\n")).toBe(true);
    expect(text.match(/^## .*$/gm)).toEqual(["## 作るもの", "## 遊び方", "## 最初に作る範囲", "## 後で足すもの"]);
    expect(text).toContain("\n- 主役が動き、ぶつかると終わる\n- URL を開くと遊べる\n");
  });

  it("人が直した本文と、ふつうの YAML の書き方を読める", () => {
    const text = [
      "---",
      "scenario: free",
      "version: 2",
      "state: reviewing",
      "answers:",
      "  kind:",
      "    text: 記録",
      "    ai: false",
      "probes: []",
      "---",
      "",
      "## 作るもの",
      "",
      "家計簿",
      "",
      "## 使い方",
      "毎日つける",
      "## 最初に作る範囲",
      "",
      "- 1 件を入れて、一覧に出る",
      "メモの行は範囲に数えない",
      "## 後で足すもの",
      "",
    ].join("\r\n");
    expect(readRequirementsFile(text)).toEqual({
      meta: { scenario: "free", version: 2, state: "reviewing", answers: { kind: { text: "記録", ai: false } }, probes: [] },
      body: { what: "家計簿", usage: "毎日つける", first: ["1 件を入れて、一覧に出る"], later: [] },
    });
  });

  it.each([
    ["先頭の YAML が無い", "## 作るもの\n"],
    ["YAML が読めない", "---\nscenario: [\n---\n"],
    ["状態が決まった値でない", writeRequirementsFile(file, HEADINGS).replace("state: asking", "state: paused")],
    ["見出しが 3 つ", writeRequirementsFile(file, HEADINGS).replace("## 後で足すもの", "後で足すもの")],
  ])("%s なら読めない", (_, text) => {
    expect(() => readRequirementsFile(text)).toThrow(RequirementsFileError);
  });

  it("読み直して戻らない本文は書かない", () => {
    expect(() => writeRequirementsFile({ ...file, body: { ...file.body, what: "a\n## b" } }, HEADINGS)).toThrow(RequirementsFileError);
    expect(() => writeRequirementsFile({ ...file, body: { ...file.body, first: ["a\nb"] } }, HEADINGS)).toThrow(RequirementsFileError);
  });
});
