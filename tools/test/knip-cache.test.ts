import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { useTempTree, write } from "./support/temp-tree.ts";

// `npm run knip` が前の回の結果を使い回しても、違反を見落とさないこと（#4263）。package.json のスクリプトの、前段と全体の knip を一時の木で打つ
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: { knip: string } };
const [cacheStep = "", whole = "", production = ""] = scripts.knip.split(" && ");
const KEY = "node_modules/.cache/knip/nd-factory-key";
const KNIP_TIMEOUT = 60_000;

const USED = "src/used.ts";
const CLEAN = {
  ".gitignore": "node_modules/\n",
  "package.json": JSON.stringify({ name: "acme", type: "module", imports: { "#mapped": "./src/mapped.ts" } }),
  "knip.jsonc": JSON.stringify({ entry: ["src/main.ts!"], project: ["src/**/*.ts!"] }),
  "src/main.ts": 'import { used } from "./used.ts";\nimport { mapped } from "#mapped";\nconsole.log(used, mapped);\n',
  [USED]: "export const used = 1;\n",
  "src/mapped.ts": "export const mapped = 1;\n",
};
const WITH_UNUSED = "export const used = 1;\nexport const unused = 2;\n";
const { makeTree } = useTempTree("knip-cache-");

function treeOf(files: Record<string, string> = {}): string {
  const tree = makeTree({ ...CLEAN, ...files });
  execFileSync("git", ["init", "--quiet"], { cwd: tree });
  return tree;
}

/** 前段と全体の knip を打ち、終了コードを返す */
function knip(tree: string): number | null {
  const node = (path: string, ...args: string[]) => spawnSync(process.execPath, [join(ROOT, path), ...args], { cwd: tree, encoding: "utf8" });
  const prepared = node(cacheStep.replace(/^node /, ""));
  if (prepared.status !== 0) throw new Error(prepared.stderr);
  return node("node_modules/knip/bin/knip.js", ...whole.split(" ").slice(1)).status;
}

describe("npm run knip の結果の使い回し", () => {
  it("2 つの実行のどちらも、作業場所の node_modules の中の既定の置き場を使う", () => {
    for (const command of [whole, production]) {
      expect(command.split(" ")).toContain("--cache");
      expect(command).not.toContain("--cache-location");
    }
  });

  it(
    "初めからある違反を、1 回目でも 2 回目でも見つける",
    () => {
      const tree = treeOf({ [USED]: WITH_UNUSED });
      expect([knip(tree), knip(tree)]).toEqual([1, 1]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "通った後に中身だけを変えて入れた違反を、使い回しを残したまま見つける",
    () => {
      const tree = treeOf();
      expect(knip(tree)).toBe(0);
      const made = statSync(join(tree, KEY)).mtimeMs;
      write(tree, USED, WITH_UNUSED);
      expect([knip(tree), knip(tree)]).toEqual([1, 1]);
      expect(statSync(join(tree, KEY)).mtimeMs).toBe(made);
    },
    KNIP_TIMEOUT,
  );

  it.each<[string, (tree: string) => void]>([
    ["import の行き先を消した", (tree) => rmSync(join(tree, USED))],
    ["package.json の解決の設定を変えた", (tree) => write(tree, "package.json", CLEAN["package.json"].replace("mapped.ts", "gone.ts"))],
  ])(
    "通った後に、読む側のファイルを変えずに%s違反を見つける",
    (_, breakIt) => {
      const tree = treeOf();
      expect(knip(tree)).toBe(0);
      breakIt(tree);
      expect([knip(tree), knip(tree)]).toEqual([1, 1]);
    },
    KNIP_TIMEOUT,
  );
});
