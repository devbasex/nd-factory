import { describe, expect, it } from "vitest";
import { askIdOf, ndfAskShowCommand, ndfRunArgs } from "../src/ndf-run.ts";

describe("ndfRunArgs", () => {
  it("表のとおりの引数の配列にする。理由に --approve・改行・引用符が入っていても、別の引数にならない", () => {
    const run = ["--output-format=json", "run"];
    expect(ndfRunArgs({ kind: "approve", issue: 12 })).toEqual([...run, "12", "--approve", "--detach"]);
    for (const reason of ["--approve", "直す\n--approve", `"'; ndf run 12 --approve; $(id)`]) {
      expect(ndfRunArgs({ kind: "reject", issue: 12, reason })).toEqual([...run, "12", `--reject=${reason}`, "--detach"]);
    }
  });
});

describe("ndfAskShowCommand", () => {
  it("質問の全文を読むコマンドは、NDF が計画の行の理由に書くものと同じ形で、ID を読み戻せる（#3489）", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(ndfAskShowCommand(id)).toBe(`ndf ask show ${id}`);
    expect(askIdOf(`全文は \`${ndfAskShowCommand(id)}\` で読めます`)).toBe(id);
  });
});
