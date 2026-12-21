import { describe, expect, it } from "vitest";

import { changedFiles, isDocument, needsE2e, scopeLine, type GitResult, type GitRun } from "../checks/src/e2e-scope.ts";

// e2e を打つかを決めるスクリプトの単体テスト（#1779）。偽の git だけを使い、子プロセスを起こさない

/** 決まった答えを返す偽の git。呼ばれた引数を `calls` に残す */
function fakeGit(answer: GitResult): { git: GitRun; calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const git: GitRun = (args) => {
    calls.push(args);
    return answer;
  };
  return { git, calls };
}

const listed = (...paths: string[]): GitResult => ({ status: 0, stdout: paths.map((path) => `${path}\0`).join("") });

describe("isDocument・needsE2e", () => {
  it.each([
    ["docs/nd-factory/detail/ci.md", true],
    ["docs/nd-factory/glossary.json", true],
    ["README.md", true],
    [".ndf/policy.md", true],
    ["apps/web/src/app.tsx", false],
    ["package-lock.json", false],
    [".github/workflows/ci.yml", false],
    ["apps/web/docs/x.ts", false],
  ])("%s は文書か: %s", (path, expected) => {
    expect(isDocument(path)).toBe(expected);
  });

  it("文書だけなら打たず、1 つでも文書でないファイルがあれば打つ", () => {
    expect(needsE2e(["docs/a.md", "AGENTS.md"])).toBe(false);
    expect(needsE2e(["docs/a.md", "apps/web/src/app.tsx"])).toBe(true);
  });

  it("変わったファイルが 0 件なら、決められないので打つ", () => {
    expect(needsE2e([])).toBe(true);
  });
});

describe("changedFiles・scopeLine", () => {
  it("基点と先端の分岐点からの差を NUL 区切りで読む", () => {
    const { git, calls } = fakeGit(listed("docs/a.md", "名前 に 空白.md"));
    expect(changedFiles(git, "base1", "head1")).toEqual(["docs/a.md", "名前 に 空白.md"]);
    expect(calls).toEqual([["diff", "--name-only", "-z", "base1...head1"]]);
  });

  it("文書だけの Pull Request は e2e=false、コードを含めば e2e=true", () => {
    expect(scopeLine(fakeGit(listed("docs/a.md", "README.md")).git, "b", "h")).toBe("e2e=false");
    expect(scopeLine(fakeGit(listed("docs/a.md", "apps/web/src/app.tsx")).git, "b", "h")).toBe("e2e=true");
  });

  it("基点が空（push の実行）なら git を読まずに e2e=true", () => {
    const { git, calls } = fakeGit(listed("docs/a.md"));
    expect(scopeLine(git, "", "")).toBe("e2e=true");
    expect(calls).toEqual([]);
  });

  it("git が失敗したら例外にし、e2e を飛ばさない", () => {
    expect(() => scopeLine(fakeGit({ status: 128, stdout: "" }).git, "b", "h")).toThrow("git diff が終了コード 128 で失敗した（b...h）");
    expect(() => scopeLine(fakeGit({ status: null, stdout: "" }).git, "b", "h")).toThrow("終了コード null");
  });
});
