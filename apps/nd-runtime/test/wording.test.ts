import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PC_CAUSES } from "@nd-factory/contracts/pc-diagnosis";
import { retiredWordsIn } from "@nd-factory/contracts/wording";
import { describe, expect, it } from "vitest";

// 利用者のターミナルに文を出すファイル（#690）。文の正本はコードの中の文字列なので、コメントを除いた文字列を読む
const FILES = ["setup.ts", "install.ts", "register.ts", "keys.ts", "status.ts", "hook.ts", "hook-settings.ts", "main.ts", "run.ts", "run/link.ts", "dev-containers.ts", "shared-documents.ts", "nd-browser.ts", "detach.ts", "detach-changes.ts", "deleted-machine.ts", "pc-diagnosis.ts"];

/** 正規表現の終わりの次の位置。文字の集まり（[…]）の中の / は終わりにしない */
function regexEnd(code: string, start: number): number {
  let j = start + 1;
  let inClass = false;
  while (j < code.length && (inClass || code[j] !== "/")) {
    if (code[j] === "[") inClass = true;
    else if (code[j] === "]") inClass = false;
    j += code[j] === "\\" ? 2 : 1;
  }
  return j + 1;
}

/** コードの中の文字列（'…'・"…"・`…`）の中身を返す。コメントと正規表現は飛ばす */
function literalsOf(code: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i]!;
    if (c === "/" && code[i + 1] === "/") i = code.indexOf("\n", i) === -1 ? code.length : code.indexOf("\n", i);
    else if (c === "/" && code[i + 1] === "*") i = code.indexOf("*/", i + 2) + 2;
    else if (c === "/" && /[=(,:;!&|?{}[]\s*$/.test(code.slice(Math.max(0, i - 20), i))) i = regexEnd(code, i);
    else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === "\\" ? 2 : 1;
      found.push(code.slice(i + 1, j));
      i = j + 1;
    } else i += 1;
  }
  return found;
}

describe("nd ランタイムの出力の言葉", () => {
  it("文字列だけを拾い、コメントの言葉は拾わない", () => {
    expect(literalsOf('// 手元のマシン\nio.out("PC を登録しました"); /* 持ち主 */ const t = `版 ${v}`;')).toEqual(["PC を登録しました", "版 ${v}"]);
  });

  it("正規表現の中の引用符を、文字列の始まりと読まない", () => {
    expect(literalsOf("const r = /a'? b[/]/;\nio.out(\"手元\"); const half = n / 2;")).toEqual(["手元"]);
  });

  it.each(PC_CAUSES)("PC の診断の $code の文に、言い換えた前の語が残っていない", ({ cause, fix }) => {
    expect([cause, fix].flatMap(retiredWordsIn)).toEqual([]);
  });

  it.each(FILES)("%s の出力に、言い換えた前の語が残っていない", (file) => {
    const code = readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");
    expect(literalsOf(code).flatMap((text) => retiredWordsIn(text).map((hit) => `${hit}: ${text}`))).toEqual([]);
  });
});
