import { expect, it } from "vitest";
import type { HelpEntry } from "../src/screens/help/catalog.ts";
import { excerptOf, findHelp, helpParts, markWords } from "../src/screens/help/search.ts";
import { helpTexts } from "../src/screens/help/texts.ts";

// ヘルプの検索（docs/nd-factory/help.md の「検索」）

const entry = (id: string, title: string, audience: HelpEntry["audience"] = "user", summary = ""): HelpEntry => ({ id, title, summary, audience, repository: undefined, path: `docs/${id}.md`, first: false });
const found = (docs: readonly (readonly [HelpEntry, string])[], query: string) => {
  const parts = new Map(docs.map(([{ id }, markdown]) => [id, helpParts(helpTexts(markdown))]));
  return findHelp(docs.map(([each]) => each), (id) => parts.get(id)!, query).map(({ entry: { id }, part }) => [id, part?.slug]);
};
const hitsIn = (text: string, words: readonly string[]) => markWords(text, words).filter(({ hit }) => hit).map((piece) => piece.text);

it("題・説明・見出し・本文にまたがっても、空白で分けたすべての語を含む文書だけを残す", () => {
  const docs = [[entry("a", "承認の手順", "user", "通知の受け取り方"), "# 題\n\n## 準備\n\n**端末**を開く\n"], [entry("b", "承認"), "本文\n"]] as const;
  expect(found(docs, "承認　通知 準備 端末を")).toEqual([["a", "準備"]]);
  expect(found(docs, "承認 無い語")).toEqual([]);
  expect(found(docs, " 　")).toEqual([]);
});

it.each([
  ["ＡＰＩ", "api の使い方"],
  ["api", "ＡＰＩ の使い方"],
  ["サーバー", "ｻｰﾊﾞｰを開く"],
])("全角と半角、大文字と小文字を区別しない: %s は「%s」に当たる", (query, body) => {
  expect(found([[entry("a", "題"), body]], query)).toEqual([["a", undefined]]);
});

it("題、使う人の文書、見出し、本文の順に先に出す", () => {
  const docs = [
    [entry("operator", "あ", "operator"), "## 承認\n"],
    [entry("body", "い"), "承認\n"],
    [entry("heading", "う"), "## 承認\n"],
    [entry("title", "承認", "contributor"), "本文\n"],
  ] as const;
  expect(found(docs, "承認").map(([id]) => id)).toEqual(["title", "heading", "body", "operator"]);
});

it("語がいちばん多く当たった見出しへ移す。同じ題の見出しは、表示と同じ行き先で分ける", () => {
  const markdown = "# 題\n\n## 承認\n\n待つ\n\n## 手順\n\n開く\n\n## 手順\n\n承認を通知で受ける\n";
  expect(found([[entry("a", "題"), markdown]], "承認 通知")).toEqual([["a", "手順-1"]]);
  expect(found([[entry("a", "題"), markdown]], "承認")).toEqual([["a", "承認"]]);
});

it("そろえると長さの変わる文字があっても、当たった語だけに印を付ける", () => {
  expect(hitsIn("…ｻｰﾊﾞｰの API と①", ["サーバー", "api", "1"])).toEqual(["ｻｰﾊﾞｰ", "API", "①"]);
  expect(markWords("承認待ち", ["承認", "認待"]).map(({ text }) => text).join("")).toBe("承認待ち");
});

it("前後の文は、当たった語を含む所だけを切り出す", () => {
  const text = `${"前".repeat(100)}承認${"後".repeat(100)}`;
  expect(excerptOf(text, ["承認"])).toBe(`…${"前".repeat(20)}承認${"後".repeat(68)}…`);
  expect(excerptOf("短い承認", ["承認"])).toBe("短い承認");
});
