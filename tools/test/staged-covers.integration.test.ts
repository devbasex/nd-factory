import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { useTempTree } from "./support/temp-tree.ts";

// 詳細設計書の covers の、commit の前の検査の結合テスト（.githooks/pre-commit と tools/checks/src/staged-covers.ts。#1607）。
// 一時のリポジトリに起点と covers の検査を写し、core.hooksPath を .githooks にして、実際に git commit を打つ。
// 漏れの検査の本体（staged-leak-scan.sh）は、いつも 0 で終える代わりのものを置く（漏れの検査は leak-scan-staged.integration.test.ts が確かめる）

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const { makeTree } = useTempTree("staged-covers-");

// CI のランナーは git の利用者の設定を持たないので、作り物の名前とメールを環境変数で渡す
const GIT_ENV = {
  GIT_AUTHOR_NAME: "acme",
  GIT_AUTHOR_EMAIL: "ops@example.com",
  GIT_COMMITTER_NAME: "acme",
  GIT_COMMITTER_EMAIL: "ops@example.com",
};

const DETAIL = "docs/nd-factory/detail/feature.md";

/** 詳細設計書の中身。`covers` の行を並べる */
const detail = (...covers: string[]) => ["---", "covers:", ...covers.map((path) => `  - "${path}"`), "---", "# 機能", ""].join("\n");

function git(root: string, ...args: string[]): { status: number | null; output: string } {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function put(root: string, files: Record<string, string>): void {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  expect(git(root, "add", "--", ...Object.keys(files)).status).toBe(0);
}

/** 起点と covers の検査を写し、詳細設計書を 1 本持つ 1 つ目のコミットを作ってから core.hooksPath を .githooks にする */
function hookedRepo(): string {
  const root = makeTree({ "tools/checks/staged-leak-scan.sh": "#!/usr/bin/env bash\nexit 0\n" });
  for (const path of [".githooks/pre-commit", "tools/checks/src/staged-covers.ts"]) cpSync(join(ROOT, path), join(root, path));
  spawnSync("chmod", ["+x", join(root, "tools/checks/staged-leak-scan.sh")]);
  expect(git(root, "init", "-q", "-b", "main").status).toBe(0);
  put(root, { [DETAIL]: detail("src/feature.ts"), "src/feature.ts": "export const a = 1;\n" });
  expect(git(root, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "base").status).toBe(0);
  expect(git(root, "config", "core.hooksPath", ".githooks").status).toBe(0);
  return root;
}

const head = (root: string) => git(root, "rev-parse", "HEAD").output.trim();

const commit = (root: string) => git(root, "commit", "-q", "-m", "change");

describe("詳細設計書の covers にテストのパスを書いた commit を止める（#1607）", () => {
  it("covers にテストのパスを足してステージすると、commit を作らずに止まり、消す行と直し方を出す", () => {
    const root = hookedRepo();
    const before = head(root);
    put(root, { [DETAIL]: detail("src/feature.ts", "src/test/feature.test.ts", "apps/web/e2e/feature.spec.ts", "src/feature.test.ts") });
    const result = commit(root);
    expect(result.status, result.output).not.toBe(0);
    expect(head(root)).toBe(before);
    expect(result.output).toContain(`${DETAIL}:4: - "src/test/feature.test.ts"`);
    expect(result.output).toContain(`${DETAIL}:5: - "apps/web/e2e/feature.spec.ts"`);
    expect(result.output).toContain(`${DETAIL}:6: - "src/feature.test.ts"`);
    expect(result.output).not.toContain(`${DETAIL}:3:`);
    expect(result.output).toContain("テスト・README・文書は covers に書かない");
    expect(result.output).toContain("この行を消す");
  });

  it("テストを含まない covers の変更は止めない", () => {
    const root = hookedRepo();
    const before = head(root);
    put(root, { [DETAIL]: detail("src/feature.ts", "src/other.ts"), "src/other.ts": "export const b = 2;\n" });
    const result = commit(root);
    expect(result.status, result.output).toBe(0);
    expect(head(root)).not.toBe(before);
  });

  it("断片に分けた詳細設計書の先頭の断片の covers にテストのパスを足しても止める（#1838）", () => {
    const root = hookedRepo();
    const before = head(root);
    const fragment = "docs/nd-factory/fragments/detail/feature/00100.md";
    put(root, { [fragment]: detail("src/feature.ts", "src/feature.test.ts") });
    const result = commit(root);
    expect(result.status, result.output).not.toBe(0);
    expect(head(root)).toBe(before);
    expect(result.output).toContain(`${fragment}:4: - "src/feature.test.ts"`);
  });

  it("詳細設計書を含まない commit は止めない（テストのファイルを足しても）", () => {
    const root = hookedRepo();
    const before = head(root);
    put(root, { "src/test/feature.test.ts": "export {};\n" });
    const result = commit(root);
    expect(result.status, result.output).toBe(0);
    expect(head(root)).not.toBe(before);
  });
});
