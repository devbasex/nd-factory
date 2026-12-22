import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { assembledFindings, assembledOf, mayAssemble } from "../checks/src/assembled-docs.ts";
import type { GitRun } from "../checks/src/e2e-scope.ts";

// まとめの文書を直に変えたかの検査の単体テスト（#1825）。偽の git だけを使い、子プロセスを起こさない

const joined = (paths: readonly string[]) => paths.map((path) => `${path}\0`).join("");

/** 基点にあるファイルと、変わったファイルを決めた偽の git */
const repo = (atBase: readonly string[], changed: readonly string[]): GitRun => ([command]) => ({ status: 0, stdout: joined(command === "ls-tree" ? atBase : changed) });

const FRAGMENTS = ["docs/app/fragments/design/00100.md", "docs/app/fragments/mock/README/00400-a.md", "docs/app/plan.md"];
const DIRECT = ["docs/app/design.md", "docs/app/mock/README.md", "docs/app/plan.md", "src/a.ts"];

describe("assembledOf・mayAssemble", () => {
  it.each([
    ["docs/app/fragments/design/00100.md", "docs/app/design.md"],
    ["docs/app/fragments/mock/README/00400-a-README.md", "docs/app/mock/README.md"],
    ["docs/app/fragments/coverage.json", null],
    ["docs/app/design.md", null],
  ])("%s を組み立てた文書は %s", (path, expected) => {
    expect(assembledOf(path)).toBe(expected);
  });

  it.each([
    ["release/v2026.12.22-0000", true],
    ["main", true],
    ["assemble/2026-12-22", true],
    ["run/1825", false],
    ["release/notes", false],
    ["feature/main", false],
    ["", false],
  ])("ブランチ %s はまとめの文書を変えてよいか: %s", (branch, expected) => {
    expect(mayAssemble(branch)).toBe(expected);
  });
});

describe("assembledFindings", () => {
  it("ふだんの Pull Request が直に変えたまとめの文書を挙げる", () => {
    expect(assembledFindings(repo(FRAGMENTS, DIRECT), "b", "h", "run/1")).toEqual(["docs/app/design.md", "docs/app/mock/README.md"]);
  });

  it.each(["release/v2026.12.22-0000", "main", "assemble/1"])("%s の Pull Request では落とさない", (branch) => {
    expect(assembledFindings(repo(FRAGMENTS, DIRECT), "b", "h", branch)).toEqual([]);
  });

  it("断片だけを変えた Pull Request は、まとめの文書が古いままでも落とさない", () => {
    expect(assembledFindings(repo(FRAGMENTS, ["docs/app/fragments/design/00150-1.md", "docs/app/new.md"]), "b", "h", "run/1")).toEqual([]);
  });

  it("初めて断片に分ける Pull Request は、基点に断片が無いので落とさない", () => {
    expect(assembledFindings(repo(["docs/app/design.md"], DIRECT), "b", "h", "run/1")).toEqual([]);
  });

  it("git が読めなければ例外にし、通さない", () => {
    expect(() => assembledFindings(() => ({ status: 128, stdout: "" }), "b", "h", "run/1")).toThrow("終了コード 128");
  });
});

it("ci.yml の必須のジョブ check が、Pull Request の履歴を取って検査を打つ", () => {
  const ci = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")) as {
    jobs: { check: { steps: { uses?: string; run?: string; if?: string; with?: Record<string, unknown>; env?: Record<string, string> }[] } };
  };
  const { steps } = ci.jobs.check;
  expect(steps.find(({ uses }) => uses?.startsWith("actions/checkout@"))?.with?.["fetch-depth"]).toBe(0);
  expect(steps.find(({ run }) => run?.includes("assembled-docs.ts"))).toEqual({
    name: expect.any(String) as string,
    if: "${{ github.event_name == 'pull_request' }}",
    env: {
      DIFF_BASE: "${{ github.event.pull_request.base.sha }}",
      DIFF_HEAD: "${{ github.event.pull_request.head.sha }}",
      DIFF_BRANCH: "${{ github.event.pull_request.head.repo.full_name == github.repository && github.head_ref || '' }}",
    },
    run: 'node tools/checks/src/assembled-docs.ts "$DIFF_BASE" "$DIFF_HEAD" "$DIFF_BRANCH"',
  });
});
