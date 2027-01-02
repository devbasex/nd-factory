import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { KINDS } from "../src/screens/shared/refusal-next.ts";

// 決まりの文書の「押した所に出す次の一手」の表が、対応の正本（refusal-next.ts）とずれたら落とす（#3865）

const DOC = new URL("../../../docs/nd-factory/refusal-rules.md", import.meta.url);

/** 表の「次の一手」の欄の始まり */
const STEPS: Readonly<Record<(typeof KINDS)[string], string>> = {
  update: "nd ランタイムの更新",
  connect: "PC の接続の確認",
  session: "動いているセッションの用意",
  browser: "PC の Chrome の登録",
  link: "GitHub の連携",
  register: "リポジトリの登録",
  visibility: "公開範囲の確認",
  app: "GitHub App の許可の確認",
  wait: "待てばよいこと",
};

/** 表にある、理由のコードと次の一手の種類の組。種類が分からない行は、欄の文のまま返す */
function documented(): string[][] {
  const section = readFileSync(DOC, "utf8").split("\n### 押した所に出す次の一手\n")[1]?.split(/\n#{2,3} /)[0] ?? "";
  const rows = section.split("\n").filter((line) => line.startsWith("|")).slice(2);
  return rows.flatMap((row) => {
    const [, , codes = "", step = ""] = row.split("|").map((cell) => cell.trim());
    const kind = Object.entries(STEPS).find(([, text]) => step.startsWith(text))?.[0] ?? step;
    return [...codes.matchAll(/`([^`]+)`/g)].map(([, code]) => [code!, kind]);
  });
}

it("表の理由のコードと次の一手が、対応の正本と過不足なく揃う", () => {
  expect(documented().sort()).toEqual(Object.entries(KINDS).sort());
});
