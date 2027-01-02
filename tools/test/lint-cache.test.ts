import { createHash } from "node:crypto";
import { readFileSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ESLint, type Linter } from "eslint";
import { describe, expect, it } from "vitest";
import { useTempTree, write } from "./support/temp-tree.ts";

// `npm run lint` が結果を使い回しても、違反を見落とさないこと（#4248）。package.json の引数のまま、一時の木を lint する
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONFIG = join(ROOT, "eslint.config.js");
const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: { lint: string } };
const { values, positionals } = parseArgs({
  args: scripts.lint.split(" ").slice(1),
  options: { cache: { type: "boolean" }, "cache-strategy": { type: "string" }, "cache-location": { type: "string" } },
  allowPositionals: true,
});

const { makeTree } = useTempTree("lint-cache-");
const FILE = "packages/core/src/sample.ts";
const CLEAN = "export const a = 1;\n";
// CLEAN と同じ長さの違反（使わない変数）
const BROKEN = "const aaaaaaaa = 1;\n";

/** 新しい ESLint で（前の回の記憶を持たずに）lint し、違反の規則を返す */
async function lint(cwd: string): Promise<(string | null)[]> {
  const eslint = new ESLint({
    cwd,
    overrideConfigFile: CONFIG,
    cache: values.cache === true,
    cacheStrategy: values["cache-strategy"] as "content",
    cacheLocation: values["cache-location"] ?? "",
  });
  return (await eslint.lintFiles(positionals)).flatMap(({ messages }) => messages.map(({ ruleId }) => ruleId));
}

describe("npm run lint の結果の使い回し", () => {
  it("すべてのファイルを調べ、結果を作業場所の node_modules の中に置く", async () => {
    const tree = makeTree({ [FILE]: CLEAN });
    await lint(tree);
    expect(positionals).toEqual(["."]);
    expect(statSync(join(tree, "node_modules/.cache/eslint")).isDirectory()).toBe(true);
  });

  it("初めからある違反を、1 回目でも 2 回目でも見つける", async () => {
    const tree = makeTree({ [FILE]: BROKEN });
    expect([await lint(tree), await lint(tree)]).toEqual([["@typescript-eslint/no-unused-vars"], ["@typescript-eslint/no-unused-vars"]]);
  });

  it("通った後に入れた違反を、長さと更新の時刻が同じでも見つける", async () => {
    expect(BROKEN).toHaveLength(CLEAN.length);
    const tree = makeTree({ [FILE]: CLEAN });
    expect(await lint(tree)).toEqual([]);
    const { atime, mtime } = statSync(join(tree, FILE));
    write(tree, FILE, BROKEN);
    utimesSync(join(tree, FILE), atime, mtime);
    expect([await lint(tree), await lint(tree)]).toEqual([["@typescript-eslint/no-unused-vars"], ["@typescript-eslint/no-unused-vars"]]);
  });

  it("入っている依存の一覧を設定に入れ、依存が変わったら前の結果を捨てる", async () => {
    const config = ((await import(pathToFileURL(CONFIG).href)) as { default: Linter.Config[] }).default;
    const installed = createHash("sha256").update(readFileSync(join(ROOT, "node_modules/.package-lock.json"))).digest("hex");
    expect(config.map(({ settings }) => settings?.["installed"]).filter(Boolean)).toEqual([installed]);
  });
});
