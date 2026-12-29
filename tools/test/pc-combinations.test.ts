import { join } from "node:path";
import { expect, it } from "vitest";
import { PC_COMBINATIONS } from "../../packages/core/test/fixtures/pc-combinations.ts";
import { DOCS, textOf } from "./support/docs-text.ts";

it("組み合わせのテストの表は、決まりの文書の「1 台の PC で起きる組み合わせ」と同じ番号と名前の行を、すべて持つ", () => {
  const [, section = ""] = textOf(join(DOCS, "refusal-rules.md")).split("## 1 台の PC で起きる組み合わせ");
  const documented = [...section.matchAll(/^\| (\d+) \| ([^|]+) \|/gm)].map(([, number, title]) => `${number}. ${title}`);
  // 1 つの行を細かく分けたものは、名前の後ろに「: 」で足す
  const listed = [...new Set(PC_COMBINATIONS.map(({ number, title }) => `${number}. ${title.split(": ")[0]}`))];
  expect(documented).toHaveLength(14);
  expect(listed).toEqual(documented);
});
