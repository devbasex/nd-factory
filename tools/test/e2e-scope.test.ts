import { describe, expect, it } from "vitest";

import { changedFiles, isOutsideE2e, needsE2e, scopeLine, type GitResult, type GitRun } from "../checks/src/e2e-scope.ts";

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

describe("isOutsideE2e・needsE2e", () => {
  // e2e が読まない置き場（#1779 の文書と、#1824 で広げた置き場）
  it.each([
    "docs/nd-factory/detail/ci.md",
    "docs/nd-factory/glossary.json",
    "README.md",
    ".ndf/policy.md",
    ".ndf/project.json",
    "infra/lib/app-stack.ts",
    "apps/api/test/modules/users.test.ts",
    "apps/nd-runtime/test/wording.test.ts",
    "apps/web/test/i18n.test.ts",
    "packages/contracts/test/rows.test.ts",
    "packages/core/test/clock.test.ts",
    "tools/checks/src/e2e-scope.ts",
    "tools/test/ci-definition.test.ts",
    ".github/workflows/docs-pages.yml",
    ".github/renovate.json",
    ".claude/skills/x/SKILL.md",
    "knip.jsonc",
  ])("%s は e2e の外", (path) => {
    expect(isOutsideE2e(path)).toBe(true);
  });

  // e2e が読む置き場と、決められない置き場（打つ側に倒す）
  it.each([
    "apps/web/src/app.tsx",
    "apps/web/e2e/support/network.ts",
    "apps/web/playwright.config.ts",
    "apps/web/docs/x.ts",
    "apps/api/src/modules/local/index.ts",
    "apps/nd-runtime/src/main.ts",
    "apps/nd-runtime/package.json",
    "packages/contracts/src/operations.ts",
    "packages/contracts/generated/dummy/users.get.json",
    "packages/core/src/clock.ts",
    "tools/test/support/temp-root.ts",
    ".github/workflows/ci.yml",
    ".github/actions/setup/action.yml",
    "package.json",
    "package-lock.json",
    ".node-version",
    "tsconfig.base.json",
    "unknown-new-place/x.ts",
  ])("%s は e2e が読むか、決められない", (path) => {
    expect(isOutsideE2e(path)).toBe(false);
  });

  it("e2e の外のファイルだけなら打たず、1 つでも e2e が読むファイルがあれば打つ", () => {
    expect(needsE2e(["docs/a.md", "AGENTS.md"])).toBe(false);
    expect(needsE2e(["infra/lib/app-stack.ts", "apps/nd-runtime/test/wording.test.ts", ".ndf/project.json"])).toBe(false);
    expect(needsE2e(["docs/a.md", "apps/web/src/app.tsx"])).toBe(true);
    expect(needsE2e(["infra/lib/app-stack.ts", "apps/nd-runtime/src/main.ts"])).toBe(true);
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

  it("e2e に関わらない変更だけの Pull Request は e2e=false、e2e が読むファイルを含めば e2e=true", () => {
    expect(scopeLine(fakeGit(listed("docs/a.md", "README.md")).git, "b", "h")).toBe("e2e=false");
    expect(scopeLine(fakeGit(listed("infra/lib/app-stack.ts", "apps/api/test/x.test.ts")).git, "b", "h")).toBe("e2e=false");
    expect(scopeLine(fakeGit(listed("docs/a.md", "apps/web/src/app.tsx")).git, "b", "h")).toBe("e2e=true");
  });

  it("基点が空（push・定期・手動の実行）なら git を読まずに e2e=true", () => {
    const { git, calls } = fakeGit(listed("docs/a.md"));
    expect(scopeLine(git, "", "")).toBe("e2e=true");
    expect(calls).toEqual([]);
  });

  it("git が失敗したら例外にし、e2e を飛ばさない", () => {
    expect(() => scopeLine(fakeGit({ status: 128, stdout: "" }).git, "b", "h")).toThrow("git diff が終了コード 128 で失敗した（b...h）");
    expect(() => scopeLine(fakeGit({ status: null, stdout: "" }).git, "b", "h")).toThrow("終了コード null");
  });
});
