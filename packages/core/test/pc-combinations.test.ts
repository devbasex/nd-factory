import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { PC_COMBINATIONS } from "./fixtures/pc-combinations.ts";

it("組み合わせのテストの表は、決まりの文書の「1 台の PC で起きる組み合わせ」と同じ番号と名前の行を、すべて持つ", () => {
  const [, section = ""] = readFileSync(new URL("../../../docs/nd-factory/refusal-rules.md", import.meta.url), "utf8").split("## 1 台の PC で起きる組み合わせ");
  const documented = [...section.matchAll(/^\| (\d+) \| ([^|]+) \|/gm)].map(([, number, title]) => `${number}. ${title}`);
  // 1 つの行を細かく分けたものは、名前の後ろに「: 」で足す
  const listed = [...new Set(PC_COMBINATIONS.map(({ number, title }) => `${number}. ${title.split(": ")[0]}`))];
  expect(documented).toHaveLength(14);
  expect(listed).toEqual(documented);
});
