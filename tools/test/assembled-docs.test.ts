import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { assembledFindings, assembledOf, glossaryDocument, reportOf } from "../checks/src/assembled-docs.ts";
import type { GitRun } from "../checks/src/e2e-scope.ts";

// まとめの文書を Git に足していないかの検査の単体テスト（#1825・#1838・#1914・#1916）。偽の git だけを使い、子プロセスを起こさない

const joined = (paths: readonly string[]) => paths.map((path) => `${path}\0`).join("");

/** 先端の用語集の設定（`.ndf/glossary.json`） */
const GLOSSARY = JSON.stringify({ version: 1, source: "docs/app/glossary.json", terms_dir: "docs/app/glossary/terms", document: "docs/app/glossary.md" });

const SOURCE = "docs/app/glossary.json";
const termsJson = (names: readonly string[]) => JSON.stringify({ terms: names.map((term) => ({ term })) });

type Repo = { atHead?: readonly string[]; changed: readonly string[]; glossary?: string | null; forkTerms?: readonly string[]; headTerms?: readonly string[] };

/** 基点 b・先端 h・分岐点 f の偽の git。先端にあるファイル（省けば断片と変わったファイル）・変わったファイル・用語集の設定（null なら無い）・分岐点と先端の語を決める */
const repo =
  ({ changed, atHead = [...FRAGMENTS, ...changed], glossary = GLOSSARY, forkTerms = [], headTerms = [] }: Repo): GitRun =>
  (args) => {
    const answers: Record<string, string | null> = {
      "show h:.ndf/glossary.json": glossary,
      [`show f:${SOURCE}`]: termsJson(forkTerms),
      [`show h:${SOURCE}`]: termsJson(headTerms),
      "merge-base b h": "f\n",
      "ls-tree -r -z --name-only h -- docs/": joined(atHead),
      "diff --name-only -z b...h": joined(changed),
    };
    const stdout = answers[args.join(" ")] ?? null;
    return stdout === null ? { status: 128, stdout: "" } : { status: 0, stdout };
  };

/** Pull Request が Git に足したまとめの文書 */
const documentsOf = (options: Repo) => assembledFindings(repo(options), "b", "h")?.documents.map(({ path }) => path) ?? [];

const FRAGMENTS = ["docs/app/fragments/design/00100.md", "docs/app/fragments/mock/README/00400-a.md", "docs/app/fragments/detail/machines/00100.md", "docs/app/plan.md"];
const DIRECT = ["docs/app/design.md", "docs/app/mock/README.md", "docs/app/detail/machines.md", "docs/app/plan.md", "src/a.ts"];
/** 語を足す Pull Request が変えるファイル（1 語 1 ファイル）と、詳細設計書に段落と表の行を足す Pull Request が変えるファイル（断片） */
const FRAGMENTS_ONLY = ["docs/app/glossary/terms/新しい語.json", "docs/app/fragments/detail/machines/00150-1838.md", "docs/app/fragments/detail/machines/00450-1838.md"];
/** 用語集の文書 */
const GLOSSARY_DOCS = ["docs/app/glossary.md", "docs/app/glossary/platform.md"];

describe("assembledOf・glossaryDocument", () => {
  it.each([
    ["docs/app/fragments/design/00100.md", "docs/app/design.md"],
    ["docs/app/fragments/mock/README/00400-a-README.md", "docs/app/mock/README.md"],
    ["docs/app/fragments/coverage.json", null],
    ["docs/app/design.md", null],
  ])("%s を組み立てた文書は %s", (path, expected) => {
    expect(assembledOf(path)).toBe(expected);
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
  it("Pull Request が足した・変えたまとめの文書（断片から組み立てる文書と用語集の文書）を挙げる", () => {
    expect(documentsOf({ changed: [...DIRECT, ...GLOSSARY_DOCS] })).toEqual([
      "docs/app/design.md",
      "docs/app/mock/README.md",
      "docs/app/detail/machines.md",
      ...GLOSSARY_DOCS,
    ]);
  });

  it("まとめの文書を Git から消す Pull Request は落とさない", () => {
    expect(assembledFindings(repo({ atHead: FRAGMENTS, changed: [...DIRECT, ...GLOSSARY_DOCS] }), "b", "h")).toBeNull();
  });

  it("語を足す Pull Request と、詳細設計書に段落や表の行を足す Pull Request は、まとめのファイルを変えずに通る", () => {
    expect(assembledFindings(repo({ changed: FRAGMENTS_ONLY }), "b", "h")).toBeNull();
  });

  it("先端に用語集の設定が無ければ、用語集を見ない", () => {
    expect(assembledFindings(repo({ changed: [...GLOSSARY_DOCS, SOURCE], glossary: null, headTerms: ["新しい語"] }), "b", "h")).toBeNull();
  });

  it("断片だけを変えた Pull Request は落とさない", () => {
    expect(assembledFindings(repo({ changed: ["docs/app/fragments/design/00150-1.md", "docs/app/new.md"] }), "b", "h")).toBeNull();
  });

  it("初めて断片に分ける Pull Request が、元の文書を Git に残して変えたら落とし、消せば落とさない", () => {
    const added = "docs/app/fragments/detail/new/00100.md";
    const changed = ["docs/app/detail/new.md", added];
    expect(documentsOf({ changed })).toEqual(["docs/app/detail/new.md"]);
    expect(documentsOf({ changed, atHead: [...FRAGMENTS, added] })).toEqual([]);
  });

  it("用語集の 1 つのファイルへ足した語を、1 語 1 ファイルの場所とともに挙げる", () => {
    const git = repo({ changed: [SOURCE], forkTerms: ["今ある語"], headTerms: ["今ある語", "新しい語"] });
    expect(assembledFindings(git, "b", "h")?.terms).toEqual([{ path: `${SOURCE} の「新しい語」`, writeTo: "docs/app/glossary/terms/新しい語.json" }]);
  });

  it("用語集の 1 つのファイルで今ある語を直す・消すだけなら落とさない", () => {
    expect(assembledFindings(repo({ changed: [SOURCE], forkTerms: ["直す語", "消す語"], headTerms: ["直す語"] }), "b", "h")).toBeNull();
  });

  it("git が読めなければ例外にし、通さない", () => {
    expect(() => assembledFindings(() => ({ status: 128, stdout: "" }), "b", "h")).toThrow("終了コード 128");
  });
});

it("落ちたときの文に、足したものごとの書く場所と、Git から外すコマンドを出す", () => {
  const found = assembledFindings(repo({ changed: ["docs/app/mock/README.md", "docs/app/glossary.md", SOURCE], headTerms: ["新しい語"] }), "b", "h");
  const report = found === null ? "" : reportOf(found);
  for (const line of [
    "docs/app/mock/README.md → docs/app/fragments/mock/README/<順番>-<Issue の番号>.md",
    "docs/app/glossary.md → docs/app/glossary/terms/<語>.json",
    "git rm --cached -- docs/app/mock/README.md docs/app/glossary.md",
    "docs/app/glossary.json の「新しい語」 → docs/app/glossary/terms/新しい語.json",
  ])
    expect(report).toContain(line);
});

it("ci.yml のcheck-static が、Pull Request の履歴を取って検査を打つ", () => {
  const ci = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")) as {
    jobs: { "check-static": { steps: { uses?: string; run?: string; if?: string; with?: Record<string, unknown>; env?: Record<string, string> }[] } };
  };
  const { steps } = ci.jobs["check-static"];
  expect(steps.find(({ uses }) => uses?.startsWith("actions/checkout@"))?.with?.["fetch-depth"]).toBe(0);
  expect(steps.find(({ run }) => run?.includes("assembled-docs.ts"))).toEqual({
    name: expect.any(String) as string,
    if: "${{ github.event_name == 'pull_request' }}",
    env: {
      DIFF_BASE: "${{ github.event.pull_request.base.sha }}",
      DIFF_HEAD: "${{ github.event.pull_request.head.sha }}",
    },
    run: 'node tools/checks/src/assembled-docs.ts "$DIFF_BASE" "$DIFF_HEAD"',
  });
});
