import { describe, expect, it } from "vitest";
import { NUMBER_FILE } from "../checks/src/data-form-check.ts";
import type { GitRun } from "../checks/src/e2e-scope.ts";
import { narrowedStableReads } from "../checks/src/stable-reads-check.ts";

// 次の stable が読める範囲の検査（#3147）。偽の git だけを使い、子プロセスを起こさない

const NEXT = "next";
const file = (to: number) => JSON.stringify({ writes: 2, reads: { from: 1, to }, ndf: { writes: 1, reads: { from: 1, to: 1 } } });

/** next が読める番号と、origin のタグ（名前 → そのコミットが読める番号）を持つ偽の git */
function repo(next: number, tags: Record<string, number>): GitRun {
  const names = Object.keys(tags);
  const shown = new Map([[`${NEXT}:${NUMBER_FILE}`, file(next)], ...names.map((name, n) => [`${n + 1}`.repeat(40) + `:${NUMBER_FILE}`, file(tags[name]!)] as const)]);
  return (args) => {
    if (args[0] === "ls-remote") return { status: 0, stdout: names.map((name, n) => `${`${n + 1}`.repeat(40)}\trefs/tags/${name}\n`).join("") };
    const stdout = shown.get(args[1] ?? "");
    return stdout === undefined ? { status: 128, stdout: "" } : { status: 0, stdout };
  };
}

describe("narrowedStableReads", () => {
  it("次の stable の data.reads.to が前の stable より小さければ、理由を返す", () => {
    expect(narrowedStableReads(repo(4, { "12.21.0": 5 }), NEXT)).toContain("12.21.0");
  });

  it.each([5, 6])("前の stable（5）以上（%i）なら通す", (to) => {
    expect(narrowedStableReads(repo(to, { "12.21.0": 5 }), NEXT)).toBeNull();
  });

  it("前の stable は、番号の最も大きいタグにする", () => {
    expect(narrowedStableReads(repo(4, { "12.21.10": 5, "12.21.9": 3 }), NEXT)).toContain("12.21.10");
    expect(narrowedStableReads(repo(4, { "12.21.10": 3, "12.21.9": 5 }), NEXT)).toBeNull();
  });

  it("stable がまだ無ければ通す。年月日の形のタグは stable とみなさない", () => {
    expect(narrowedStableReads(repo(4, {}), NEXT)).toBeNull();
    expect(narrowedStableReads(repo(4, { "2026.12.28-0524": 5 }), NEXT)).toBeNull();
  });

  it("origin のタグか番号のファイルを読めなければ、通さずに投げる", () => {
    const git = repo(4, { "12.21.0": 5 });
    expect(() => narrowedStableReads((args) => (args[0] === "ls-remote" ? { status: 128, stdout: "" } : git(args)), NEXT)).toThrow(/タグを読めない/);
    expect(() => narrowedStableReads((args) => (args[1]?.startsWith("1") ? { status: 128, stdout: "" } : git(args)), NEXT)).toThrow(/を読めない/);
  });
});
