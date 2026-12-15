import { describe, expect, it } from "vitest";
import { ndfRunArgs } from "../src/ndf-run.ts";

describe("ndfRunArgs", () => {
  it("表のとおりの引数の配列にする。理由に --approve・改行・引用符が入っていても、別の引数にならない", () => {
    const run = ["--output-format=json", "run"];
    expect(ndfRunArgs({ kind: "approve", issue: 12 })).toEqual([...run, "12", "--approve", "--detach"]);
    for (const reason of ["--approve", "直す\n--approve", `"'; ndf run 12 --approve; $(id)`]) {
      expect(ndfRunArgs({ kind: "reject", issue: 12, reason })).toEqual([...run, "12", `--reject=${reason}`, "--detach"]);
    }
  });
});
