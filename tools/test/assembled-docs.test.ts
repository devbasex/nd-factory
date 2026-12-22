import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { assembledFindings, assembledOf, glossaryDocument, mayAssemble } from "../checks/src/assembled-docs.ts";
import type { GitRun } from "../checks/src/e2e-scope.ts";

// まとめの文書を直に変えたかの検査の単体テスト（#1825・#1838）。偽の git だけを使い、子プロセスを起こさない

const joined = (paths: readonly string[]) => paths.map((path) => `${path}\0`).join("");

/** 基点の用語集の設定（`.ndf/glossary.json`） */
const GLOSSARY = JSON.stringify({ version: 1, source: "docs/app/glossary.json", terms_dir: "docs/app/glossary/terms", document: "docs/app/glossary.md" });

/** 基点にあるファイルと、変わったファイルと、基点の用語集の設定（null なら無い）を決めた偽の git */
const repo =
  (atBase: readonly string[], changed: readonly string[], glossary: string | null = GLOSSARY): GitRun =>
  ([command]) => {
    if (command === "show") return glossary === null ? { status: 128, stdout: "" } : { status: 0, stdout: glossary };
    return { status: 0, stdout: joined(command === "ls-tree" ? atBase : changed) };
  };

const FRAGMENTS = ["docs/app/fragments/design/00100.md", "docs/app/fragments/mock/README/00400-a.md", "docs/app/fragments/detail/machines/00100.md", "docs/app/plan.md"];
const DIRECT = ["docs/app/design.md", "docs/app/mock/README.md", "docs/app/detail/machines.md", "docs/app/plan.md", "src/a.ts"];
/** 語を足す Pull Request が変えるファイル（1 語 1 ファイル）と、詳細設計書に段落と表の行を足す Pull Request が変えるファイル（断片） */
const FRAGMENTS_ONLY = ["docs/app/glossary/terms/新しい語.json", "docs/app/fragments/detail/machines/00150-1838.md", "docs/app/fragments/detail/machines/00450-1838.md"];
/** 用語集の文書 */
const GLOSSARY_DOCS = ["docs/app/glossary.md", "docs/app/glossary/platform.md"];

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
    ["assemble/2026-12-22", false],
    ["run/1825", false],
    ["release/notes", false],
    ["feature/main", false],
    ["", false],
  ])("ブランチ %s はまとめの文書を変えてよいか: %s", (branch, expected) => {
    expect(mayAssemble(branch)).toBe(expected);
  });

  it.each([
    ["docs/app/glossary.md", true],
    ["docs/app/glossary/platform.md", true],
    ["docs/app/glossary/terms/語.json", false],
    ["docs/app/glossary/terms/a.md", false],
    ["docs/app/glossary.json", false],
    ["docs/app/glossary-old.md", false],
  ])("%s は用語集の文書か: %s", (path, expected) => {
    expect(glossaryDocument(path, "docs/app/glossary.md")).toBe(expected);
  });
});

describe("assembledFindings", () => {
  it("ふだんの Pull Request が直に変えたまとめの文書（断片から組み立てる文書と用語集の文書）を挙げる", () => {
    expect(assembledFindings(repo(FRAGMENTS, [...DIRECT, ...GLOSSARY_DOCS]), "b", "h", "run/1")).toEqual([
      "docs/app/design.md",
      "docs/app/mock/README.md",
      "docs/app/detail/machines.md",
      ...GLOSSARY_DOCS,
    ]);
  });

  it.each(["release/v2026.12.22-0000", "main"])("%s の Pull Request では落とさない", (branch) => {
    expect(assembledFindings(repo(FRAGMENTS, [...DIRECT, ...GLOSSARY_DOCS]), "b", "h", branch)).toEqual([]);
  });

  it("手で組み立てる assemble/ のブランチは除かない（組み立ては版上げの PR だけが入れる）", () => {
    expect(assembledFindings(repo(FRAGMENTS, DIRECT), "b", "h", "assemble/1")).toEqual(["docs/app/design.md", "docs/app/mock/README.md", "docs/app/detail/machines.md"]);
  });

  it("語を足す Pull Request と、詳細設計書に段落や表の行を足す Pull Request は、まとめのファイルを変えずに通る", () => {
    expect(assembledFindings(repo(FRAGMENTS, FRAGMENTS_ONLY), "b", "h", "run/1")).toEqual([]);
  });

  it("基点に用語集の設定が無ければ、用語集の文書を見ない", () => {
    expect(assembledFindings(repo(FRAGMENTS, GLOSSARY_DOCS, null), "b", "h", "run/1")).toEqual([]);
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
