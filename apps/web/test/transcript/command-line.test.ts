import { describe, expect, it } from "vitest";
import { lastHumanOf } from "../../src/screens/local/chunks.ts";
import { classifyLine } from "../../src/transcript/classify.ts";
import { sourceLine } from "./fixture.ts";

// コマンドとスキルの行の見分けと、左の一覧の行の説明（#795）。行の形は Claude Code 2.1 系の写しで、値は作り物

const skill = (args: string | null) =>
  `<command-message>acme:build</command-message>\n<command-name>/acme:build</command-name>${args === null ? "" : `\n<command-args>${args}</command-args>`}`;
const builtIn = (name: string, args: string) =>
  `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`;
const line = (content: string, uuid = "u-1") => JSON.stringify({ type: "user", uuid, message: { role: "user", content } });

/** 端末に残った写し（元のバイト列）から出す、一覧の行の説明 */
function descriptionOf(...contents: string[]): string | null {
  const bytes = Buffer.from(contents.map((content, i) => `${line(content, `u-${i}`)}\n`).join(""));
  return lastHumanOf([{ seq: 1, file_id: "0123456789abcdef-0", offset: 0, length: bytes.length, body: bytes.toString("base64"), gap: false, gap_reason: null, read_at: "2026-01-02T00:00:00.000Z" }]);
}

describe("コマンドで始めた会話の説明", () => {
  it.each([
    ["スキル", skill("574"), "/acme:build 574"],
    ["複数行の引数", skill("574\n見本: <b> の説明"), "/acme:build 574\n見本: <b> の説明"],
    ["引数の印が無いスキル", skill(null), "/acme:build"],
    ["引数が空のスキル", skill(""), "/acme:build"],
    ["組み込みのコマンド", builtIn("goal", "見本: 目標"), "/goal 見本: 目標"],
    ["引数の無い組み込みのコマンド", builtIn("compact", ""), "/compact"],
  ])("%sは、打ったコマンドと引数だけになる", (_, content, expected) => {
    expect(descriptionOf(content)).toBe(expected);
  });

  it("後の発言があればそれを使い、引数の無いコマンドが後ろに続いても発言を残す", () => {
    expect(descriptionOf(skill("574"), "見本: 後の発言")).toBe("見本: 後の発言");
    expect(descriptionOf("見本: 前の発言", skill("574"))).toBe("/acme:build 574");
    expect(descriptionOf("見本: 前の発言", builtIn("exit", ""))).toBe("見本: 前の発言");
  });

  it.each([
    ["文の途中に書いた", "見本: <command-name> が一覧に出ます"],
    ["頭に書いた", "<command-name> が一覧に出ます"],
    ["貼り付けた後に文を続けた", `${skill("574")}\nこれは何ですか`],
    ["文の後に貼り付けた", `これは何ですか\n${skill("574")}`],
  ])("人が印を%s発言は、そのまま出る", (_, content) => {
    expect(classifyLine(sourceLine(line(content)))).toMatchObject({ kind: "human", text: content });
    expect(descriptionOf(content)).toBe(content);
  });
});
