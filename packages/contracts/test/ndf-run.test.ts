import { describe, expect, it } from "vitest";
import { ndfRunArgs } from "../src/ndf-run.ts";

describe("ndfRunArgs", () => {
  it("表のとおりの引数の配列にする。理由に --approve・改行・引用符が入っていても、別の引数にならない", () => {
    const run = ["--output-format=json", "run"];
    expect(ndfRunArgs({ kind: "start", issues: [12, 13], concurrency: null })).toEqual([...run, "12", "13", "--detach"]);
    expect(ndfRunArgs({ kind: "start", issues: [12], concurrency: 2 })).toEqual([...run, "12", "--detach", "--concurrency", "2"]);
    expect(ndfRunArgs({ kind: "approve", issue: 12 })).toEqual([...run, "12", "--approve", "--detach"]);
    expect(ndfRunArgs({ kind: "stop", issues: [12, 13] })).toEqual([...run, "--stop", "12", "13"]);
    for (const reason of ["--approve", "直す\n--approve", `"'; ndf run 12 --approve; $(id)`]) {
      expect(ndfRunArgs({ kind: "reject", issue: 12, reason })).toEqual([...run, "12", `--reject=${reason}`, "--detach"]);
    }
  });
});
