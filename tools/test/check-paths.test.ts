import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, matchesGlob, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// .ndf/project.json の静的解析の対象（paths）が、その検査の結果を変え得るファイルを漏らさないこと（#4263）。
// 漏れると、NDF は手元の検査を飛ばし、CI で初めて落ちる
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
type Suite = { name: string; command: string; paths: string[] };
const { test } = JSON.parse(readFileSync(join(ROOT, ".ndf/project.json"), "utf8")) as { test: { suites: Suite[] } };
const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };

function suiteOf(name: string): Suite {
  const suite = test.suites.find((one) => one.name === name);
  if (suite === undefined) throw new Error(`.ndf/project.json に検査が無い: ${name}`);
  return suite;
}

/** NDF と同じ決まりで、対象がファイルに当たるか。空ならすべて。接頭辞（ディレクトリ）か、根からの glob で、後に書いた行（`!` は外す）が勝つ */
function covers(paths: readonly string[], file: string): boolean {
  if (paths.length === 0 || paths.some((path) => file === path || file.startsWith(`${path}/`))) return true;
  // Node.js の glob は、`.` で始まる名前に ** が当たらない。NDF の照合は当たるので、先頭の . を替えて比べる
  const shown = (path: string) => path.replace(/(^|\/)\./g, "$1_");
  const last = paths.findLast((path) => matchesGlob(shown(file), shown(path.replace(/^!/, ""))));
  return last !== undefined && !last.startsWith("!");
}

/** ファイルと、そこから import で辿れるリポジトリのファイル（根からの相対） */
function importedFrom(entries: readonly string[]): string[] {
  const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, resolveJsonModule: true };
  const cache = ts.createModuleResolutionCache(ROOT, (name) => name, options);
  const seen = new Set(entries.map((entry) => join(ROOT, entry)));
  // 辿りながら足したファイルも、この繰り返しの中で読む
  for (const file of seen) {
    if (!/\.tsx?$/.test(file)) continue;
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8")).importedFiles) {
      const found = ts.resolveModuleName(fileName, file, options, ts.sys, cache).resolvedModule?.resolvedFileName;
      if (found !== undefined && !found.includes("/node_modules/")) seen.add(found);
    }
  }
  return [...seen].map((file) => relative(ROOT, file));
}

/** 検査のコマンドが起こすファイル。Vitest で打つものは、その設定のファイルも入る */
function entriesOf({ command }: Suite): string[] {
  const script = scripts[command.replace(/^npm run /, "")] ?? command;
  return [...script.split(" ").filter((word) => word.endsWith(".ts")), ...(script.includes("vitest") ? ["vitest.config.ts"] : [])];
}

/** リポジトリのコードをすべて見るテストの制限時間。数秒の処理でも、ほかの処理と並ぶと既定の 5 秒を超えることがある */
const WHOLE_REPO_TIMEOUT = 60_000;

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter((path) => path !== "" && existsSync(join(ROOT, path)));

/** `npm run lint`（`eslint .`）が調べる Git のファイル。設定の `files` のどれにも当たらないファイルと、除外したファイルには、設定が無い */
async function lintedFiles(): Promise<string[]> {
  const eslint = new ESLint({ cwd: ROOT });
  const configs = await Promise.all(tracked.map((file) => eslint.calculateConfigForFile(join(ROOT, file))));
  return tracked.filter((_, index) => configs[index] !== undefined);
}

/** `npm run typecheck` が読む Git のファイル。各ワークスペースの tsconfig と、その include と、そこから import で辿れるファイル */
function typecheckedFiles(): string[] {
  const configs = tracked.filter((file) => /(^|\/)tsconfig[^/]*\.json$/.test(file));
  const included = configs
    .filter((file) => file.endsWith("/tsconfig.json"))
    .flatMap((file) => ts.parseJsonConfigFileContent(ts.readConfigFile(join(ROOT, file), ts.sys.readFile).config, ts.sys, join(ROOT, dirname(file))).fileNames);
  const files = new Set([...configs, ...importedFrom(included.map((file) => relative(ROOT, file)))]);
  return tracked.filter((file) => files.has(file));
}

/** import でなく、ファイルとして読むもの */
const READ: Record<string, RegExp> = {
  "contracts-generated":
    /^(packages\/contracts\/(data|generated|schema)\/|packages\/contracts\/src\/operations\/machine\/|apps\/api\/src\/modules\/local\/parts|apps\/nd-runtime\/session\/|apps\/web\/src\/(i18n\/|routes\/route-operations\.generated\.ts$|ui\/tokens)|docs\/nd-factory\/fragments\/detail\/web-routes\/|docs\/operations\/setup\.md$|infra\/settings\.example\.json$|package(-lock)?\.json$)/,
  "ci-rules": /^(\.github\/workflows\/|\.ndf\/project\.json$|tools\/test\/|apps\/web\/playwright(\.speed)?\.config\.ts$|package(-lock)?\.json$)/,
  "wording-rules": /^(apps\/nd-runtime\/src\/|apps\/web\/src\/i18n\/|package(-lock)?\.json$)/,
};

describe("静的解析の対象（.ndf/project.json の paths）", () => {
  it.each(Object.entries(READ))("%s は、起こすファイル・import で辿れるファイル・読むファイルの変更で流れる", (name, read) => {
    const suite = suiteOf(name);
    const files = new Set([...importedFrom(entriesOf(suite)), ...tracked.filter((file) => read.test(file))]);
    expect(files.size).toBeGreaterThan(entriesOf(suite).length);
    expect([...files].filter((file) => !covers(suite.paths, file))).toEqual([]);
  });

  it("knip は、コードと設定と、コードが URL で指す文書の変更で流れ、ほかの文書だけの変更では流れない", () => {
    const { paths } = suiteOf("knip");
    const code = tracked.filter((file) => /\.(ts|tsx|js|mjs|cjs)$/.test(file));
    // knip は new URL("…", import.meta.url) の行き先も辿る
    const pointed = code.flatMap((file) =>
      [...readFileSync(join(ROOT, file), "utf8").matchAll(/new URL\(\s*["'`](\.[^"'`$]+)["'`]\s*,\s*import\.meta\.url/g)].map(([, to = ""]) => join(dirname(file), to)),
    );
    const files = tracked.filter((file) => !file.startsWith("docs/") || code.includes(file) || pointed.includes(file));
    expect(files).toContain("docs/nd-factory/refusal-rules.md");
    expect(files.filter((file) => !covers(paths, file))).toEqual([]);
    expect(covers(paths, "docs/nd-factory/plan.md")).toBe(false);
  });

  it("eslint は、ESLint が調べるファイルと、結果を変える設定と依存の変更で流れる", async () => {
    const files = await lintedFiles();
    expect(files).toEqual(expect.arrayContaining(["eslint.config.js", ".dependency-cruiser.cjs", "apps/web/src/main.tsx", "tools/test/check-paths.test.ts"]));
    // 設定は、入っている依存の一覧と、packages/contracts の exports（料金プランの名前）を読む
    const read = ["package.json", "package-lock.json", "packages/contracts/package.json"];
    expect([...files, ...read].filter((file) => !covers(suiteOf("eslint").paths, file))).toEqual([]);
  }, WHOLE_REPO_TIMEOUT);

  it("typecheck は、型検査が読むファイルと、依存の一覧の変更で流れる", () => {
    const files = typecheckedFiles();
    expect(files).toEqual(expect.arrayContaining(["tsconfig.base.json", "packages/core/tsconfig.json", "apps/web/src/main.tsx", "tools/test/check-paths.test.ts"]));
    // ワークスペースどうしの import は、相手の package.json の exports で行き先が決まる
    const read = tracked.filter((file) => /^((apps|packages)\/[^/]+\/|infra\/|tools\/)?package\.json$/.test(file) || file === "package-lock.json");
    expect([...files, ...read].filter((file) => !covers(suiteOf("typecheck").paths, file))).toEqual([]);
  }, WHOLE_REPO_TIMEOUT);

  it.each(["eslint", "typecheck"])("%s は、文書だけの変更では流れない", (name) => {
    const documents = tracked.filter((file) => file.endsWith(".md"));
    expect(documents).toContain("docs/nd-factory/plan.md");
    expect(documents.filter((file) => covers(suiteOf(name).paths, file))).toEqual([]);
  });

  // 受け持ちの無いファイルと、使わない語を、リポジトリのすべてのファイルで見る
  it("docs-rules は、どのファイルの変更でも流れる", () => {
    expect(suiteOf("docs-rules").paths).toEqual([]);
  });

  it.each([
    ["contracts-generated", "docs/nd-factory/plan.md"],
    ["ci-rules", "apps/api/src/entries/api-fn.ts"],
    ["wording-rules", "infra/lib/diagnosis/handler.ts"],
    ["eslint", "packages/core/tsconfig.json"],
    ["typecheck", "eslint.config.js"],
  ])("%s は、関係しない変更（%s）では流れない", (name, file) => {
    expect(tracked).toContain(file);
    expect(covers(suiteOf(name).paths, file)).toBe(false);
  });
});
