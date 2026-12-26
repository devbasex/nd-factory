import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { write } from "./support/temp-tree.ts";

// knip.jsonc が、使われない書き出し・依存・ファイルと、使われない除外を落とすことを確かめる（#1 の決定 4・8）。
// 一時の木にワークスペースの形を組み、設定のファイルを写して knip を子のプロセスで打つ
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONFIG = join(ROOT, "knip.jsonc");
const KNIP_BIN = join(ROOT, "node_modules", "knip", "bin", "knip.js");
// knip の 1 回の実行は数秒かかる
const KNIP_TIMEOUT = 120_000;

type WorkspaceConfig = { entry?: string[]; ignoreDependencies?: string[]; ignoreBinaries?: string[]; includeEntryExports?: boolean };
type KnipConfig = { treatConfigHintsAsErrors?: boolean; tags?: string[]; workspaces: Record<string, WorkspaceConfig> };

/** knip.jsonc を読む（注釈つきの JSON を TypeScript の読み手で解く） */
function readConfig(): KnipConfig {
  const { config, error } = ts.parseConfigFileTextToJson(CONFIG, readFileSync(CONFIG, "utf8"));
  if (error !== undefined) throw new Error(`knip.jsonc を解けない: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  return config as KnipConfig;
}

/** 作り物のワークスペース（置き場と package.json の追加の鍵） */
const WORKSPACES: { dir: string; manifest: Record<string, unknown> }[] = [
  { dir: "packages/contracts", manifest: { exports: { "./schema": "./src/schema.ts" } } },
  { dir: "apps/api", manifest: { dependencies: { "@nd-factory/contracts": "*" } } },
  { dir: "apps/nd-runtime", manifest: {} },
  { dir: "apps/browser-extension", manifest: {} },
  { dir: "apps/web", manifest: { exports: { "./main": "./src/main.ts" } } },
  { dir: "infra", manifest: {} },
  { dir: "tools", manifest: {} },
];

/** 生成した操作の一覧で操作を絞る、ルートごとのクライアントの置き場（フロントの設計の「API へ送る部品」） */
const GENERATED = "apps/web/src/app/operations.ts";
const GENERATED_BASE = "export const usedCall = 1;\n";

/** 設定の手掛かりに依らない木の中身。ルートのスクリプトが打つファイルと exports が入口になる */
const BASE_FILES: Record<string, string> = {
  // exports の入口から使う書き出し（当たらない）
  "packages/contracts/src/schema.ts": 'import { used } from "./internal.ts";\nexport const schema = used;\n',
  "packages/contracts/src/internal.ts": "export const used = 1;\n",
  // フロントの起点と、起点が使うルートごとのクライアント
  "apps/web/src/main.ts": 'import { usedCall } from "./app/operations.ts";\nconsole.log(usedCall);\n',
  [GENERATED]: GENERATED_BASE,
  "infra/setup/nd-setup.ts": "export const setup = 1;\n",
  "tools/ref-check/src/ref-check.ts": "export const refCheck = 1;\n",
};
const ROOT_SCRIPTS = { "nd-setup": "node infra/setup/nd-setup.ts", "ref-check": "node tools/ref-check/src/ref-check.ts" };

type Tree = {
  config: KnipConfig;
  /** 置き場ごとの package.json の差し替え */
  manifest?: (dir: string, manifest: Record<string, unknown>) => Record<string, unknown>;
  files?: Record<string, string>;
};

const trees: string[] = [];

afterEach(() => {
  for (const t of trees.splice(0)) rmSync(t, { recursive: true, force: true });
});

/** 設定の入口から木に置くファイルのパスを求める。末尾の ! は knip の production の印で、パスの一部ではない。`*` は、当たる名前の 1 つに替える */
function entryPath(entry: string): string {
  return entry.replace(/!$/, "").replaceAll("*", "acme");
}

/** ワークスペース 1 件の設定を差し替えた設定を返す（元の設定は変えない） */
function withWorkspace(config: KnipConfig, dir: string, workspace: WorkspaceConfig): KnipConfig {
  return { ...config, workspaces: { ...config.workspaces, [dir]: workspace } };
}

/** 作り物のワークスペースの package.json に、除外する依存と、除外する実行ファイルを打つスクリプトを載せたものを返す */
function workspaceManifest(ws: (typeof WORKSPACES)[number], wsConfig: WorkspaceConfig): Record<string, unknown> {
  const ignored = Object.fromEntries((wsConfig.ignoreDependencies ?? []).map((d) => [d, "0.0.0"]));
  const base: Record<string, unknown> = { name: `@nd-factory/${ws.dir.split("/").at(-1)}`, private: true, type: "module", ...ws.manifest };
  const binaries = Object.fromEntries((wsConfig.ignoreBinaries ?? []).map((b) => [`uses-${b}`, `${b} --version`]));
  return {
    ...base,
    devDependencies: { ...(base.devDependencies as object | undefined), ...ignored },
    ...(Object.keys(binaries).length > 0 ? { scripts: { ...(base.scripts as object | undefined), ...binaries } } : {}),
  };
}

/** 設定の入口と除外に合わせた木を組む。入口のファイルを置き、除外する依存と、除外する実行ファイルを打つスクリプトを package.json に載せる */
function buildTree({ config, manifest = (_d, m) => m, files = {} }: Tree): string {
  const root = mkdtempSync(join(tmpdir(), "knip-config-"));
  trees.push(root);
  write(root, "package.json", JSON.stringify({ name: "acme-root", private: true, type: "module", workspaces: ["packages/*", "apps/*", "infra", "tools"], scripts: ROOT_SCRIPTS }));
  for (const entry of config.workspaces["."]?.entry ?? []) write(root, entryPath(entry), 'console.log("entry");\n');
  for (const ws of WORKSPACES) {
    const wsConfig = config.workspaces[ws.dir] ?? {};
    write(root, join(ws.dir, "package.json"), JSON.stringify(manifest(ws.dir, workspaceManifest(ws, wsConfig))));
    const usesContracts = "@nd-factory/contracts" in ((ws.manifest.dependencies as Record<string, string> | undefined) ?? {});
    for (const entry of wsConfig.entry ?? []) {
      const path = entryPath(entry);
      if (/[?{}[\]!]/.test(path)) throw new Error(`アスタリスクの外の入口の glob はこのテストの木に置けない: ${ws.dir} の ${entry}`);
      // 入口は起点で、書き出しを持たない（includeEntryExports で入口の書き出しも照らすため、書き出すと当たる）。
      // 宣言した依存だけを読む（宣言の無い依存を読むと knip が未宣言の依存として当て、宣言して読まないと使われない依存として当てる）
      write(root, join(ws.dir, path), usesContracts ? 'import { schema } from "@nd-factory/contracts/schema";\nconsole.log(schema);\n' : 'console.log("entry");\n');
    }
  }
  for (const [path, content] of Object.entries({ ...BASE_FILES, ...files })) write(root, path, content);
  write(root, "knip.jsonc", JSON.stringify(config));
  return root;
}

type KnipIssue = { file: string; dependencies?: { name: string }[]; devDependencies?: { name: string }[]; exports?: { name: string }[] };
type KnipRun = { status: number | null; files: string[]; issues: KnipIssue[]; output: string };

/** 木で knip を打ち、終了コードと当たりを返す。当たりは JSON の報告のファイルで、設定の手掛かりは標準の出力で読む */
function runKnip(root: string, args: string[] = ["--no-progress"]): KnipRun {
  const reportPath = join(root, ".knip-report.json");
  const run = spawnSync(process.execPath, [KNIP_BIN, ...args, "--reporter", "symbols", "--reporter", "json", "--output-file", `json=${reportPath}`], {
    cwd: root,
    encoding: "utf8",
  });
  const output = `${run.stdout}\n${run.stderr}`;
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as { issues: (KnipIssue & { files?: { name: string }[] })[] };
  const files = report.issues.filter((i) => (i.files ?? []).length > 0).map((i) => i.file);
  return { status: run.status, files, issues: report.issues, output };
}

/** ルートの package.json のスクリプト `knip` が打つ knip の実行ごとの引数（`&&` でつないだ順） */
function knipScriptRuns(): string[][] {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const script = manifest.scripts.knip;
  if (script === undefined) throw new Error("ルートの package.json にスクリプト knip が無い");
  return script.split("&&").map((command) => {
    const [bin, ...args] = command.trim().split(/\s+/);
    if (bin !== "knip") throw new Error(`スクリプト knip が knip の外を打つ: ${command}`);
    return args;
  });
}

/** スクリプト `knip` のとおりに打ち、どれかが落ちた最初の実行を返す（すべて通れば最後の実行） */
function runKnipScript(root: string, runs = knipScriptRuns()): KnipRun {
  let last: KnipRun | undefined;
  for (const args of runs) {
    last = runKnip(root, args);
    if (last.status !== 0) return last;
  }
  if (last === undefined) throw new Error("スクリプト knip に実行が無い");
  return last;
}

const exportsOf = (run: KnipRun) => run.issues.flatMap((i) => (i.exports ?? []).map((e) => `${i.file}:${e.name}`));
const depsOf = (run: KnipRun) => run.issues.flatMap((i) => [...(i.dependencies ?? []), ...(i.devDependencies ?? [])].map((d) => `${i.file}:${d.name}`));

describe("buildTree が置くワークスペースの package.json", () => {
  const config: KnipConfig = {
    workspaces: {
      "apps/api": { ignoreDependencies: ["nd-ignored-a", "nd-ignored-b"], ignoreBinaries: ["nd-bin-a", "nd-bin-b"] },
      infra: { ignoreDependencies: [], ignoreBinaries: [] },
    },
  };
  const readManifest = (root: string, dir: string) => JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as unknown;
  const apiManifest = {
    name: "@nd-factory/api",
    private: true,
    type: "module",
    dependencies: { "@nd-factory/contracts": "*" },
    devDependencies: { "nd-ignored-a": "0.0.0", "nd-ignored-b": "0.0.0" },
    scripts: { "uses-nd-bin-a": "nd-bin-a --version", "uses-nd-bin-b": "nd-bin-b --version" },
  };

  it("除外する依存を devDependencies に、除外する実行ファイルを打つスクリプトを scripts に載せる", () => {
    const root = buildTree({ config });
    expect(readManifest(root, "apps/api")).toStrictEqual(apiManifest);
  });

  it("除外が無いか空のワークスペースは、空の devDependencies を持ち、scripts を持たない", () => {
    const root = buildTree({ config });
    expect(readManifest(root, "packages/contracts")).toStrictEqual({
      name: "@nd-factory/contracts",
      private: true,
      type: "module",
      exports: { "./schema": "./src/schema.ts" },
      devDependencies: {},
    });
    expect(readManifest(root, "infra")).toStrictEqual({ name: "@nd-factory/infra", private: true, type: "module", devDependencies: {} });
  });

  it("差し替えは除外を載せた後の package.json を置き場ごとに受け、戻り値をそのまま書く", () => {
    const seen: Record<string, unknown> = {};
    const root = buildTree({
      config,
      manifest: (dir, m) => {
        seen[dir] = m;
        return { replaced: dir };
      },
    });
    expect(Object.keys(seen)).toEqual(WORKSPACES.map((ws) => ws.dir));
    expect(seen["apps/api"]).toStrictEqual(apiManifest);
    for (const { dir } of WORKSPACES) expect(readManifest(root, dir), dir).toStrictEqual({ replaced: dir });
  });
});

describe("受け入れ条件 1・5・12: knip.jsonc の使っていないものの検出（決定 4・8）", () => {
  const config = readConfig();

  it("設定の手掛かりを誤りにし、タグで除外せず、フロントのワークスペースは入口の書き出しも照らす", () => {
    expect(config.treatConfigHintsAsErrors).toBe(true);
    expect(config.tags).toBeUndefined();
    expect(config.workspaces["apps/web"]?.includeEntryExports).toBe(true);
  });

  const unusedCall = { [GENERATED]: `${GENERATED_BASE}export const unusedCall = 3;\n` };
  const exposeGenerated = (dir: string, m: Record<string, unknown>) =>
    dir === "apps/web" ? { ...m, exports: { ...(m.exports as object), "./operations": "./src/app/operations.ts" } } : m;

  it(
    "ルートごとのクライアントの使われない書き出しは当たる",
    () => {
      const run = runKnip(buildTree({ config, files: unusedCall }));
      expect(run.status).toBe(1);
      expect(exportsOf(run)).toEqual([`${GENERATED}:unusedCall`]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "ルートごとのクライアントを package.json の exports で公開しても、使われない書き出しは当たる",
    () => {
      const run = runKnip(buildTree({ config, manifest: exposeGenerated, files: unusedCall }));
      expect(run.status).toBe(1);
      expect(exportsOf(run)).toEqual([`${GENERATED}:unusedCall`]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "`@screenPending` を付けた使われない書き出しも当たる",
    () => {
      const files = { [GENERATED]: `${GENERATED_BASE}/** @screenPending #4 */\nexport const pendingCall = 2;\n` };
      const run = runKnip(buildTree({ config, files }));
      expect(run.status).toBe(1);
      expect(exportsOf(run)).toEqual([`${GENERATED}:pendingCall`]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "入口の書き出しを照らさない設定では、exports で公開した使われない呼び出しが当たらない（includeEntryExports が要る）",
    () => {
      const { includeEntryExports: _ie, ...web } = config.workspaces["apps/web"] ?? {};
      const without = withWorkspace(config, "apps/web", web);
      const run = runKnip(buildTree({ config: without, manifest: exposeGenerated, files: unusedCall }));
      expect(exportsOf(run)).toEqual([]);
    },
    KNIP_TIMEOUT,
  );

  // テストが呼び出しを import していても、フロントの入口から呼ばなければ使われない書き出しとして落とす
  const testOf = (call: string) => `import { expect, it } from "vitest";\nimport { ${call} } from "../src/app/operations.ts";\nit("calls", () => expect(${call}).toBeDefined());\n`;
  const testOnlyCall = {
    ...unusedCall,
    "apps/web/test/calls.test.ts": testOf("unusedCall"),
  };
  const withVitest = (dir: string, m: Record<string, unknown>) =>
    dir === "apps/web" ? { ...m, devDependencies: { ...(m.devDependencies as object), vitest: "0.0.0" } } : m;

  it(
    "スクリプト knip は、テストだけが呼ぶ書き出しを、フロントの入口から使われないものとして落とす",
    () => {
      const run = runKnipScript(buildTree({ config, manifest: withVitest, files: testOnlyCall }));
      expect(run.status).toBe(1);
      expect(exportsOf(run)).toEqual([`${GENERATED}:unusedCall`]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "通常のモードだけでは、テストだけが呼ぶ書き出しが当たらない（production の実行が要る）",
    () => {
      const tree = buildTree({ config, manifest: withVitest, files: testOnlyCall });
      const run = runKnip(tree);
      expect({ status: run.status, exports: exportsOf(run) }).toEqual({ status: 0, exports: [] });
      const production = knipScriptRuns().filter((args) => args.includes("--production"));
      expect(production).toEqual([["--no-progress", "--production", "--workspace", "apps/web"]]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "スクリプト knip は、揃った木とテストを足した木で当たりが 0 件",
    () => {
      const tree = buildTree({ config, manifest: withVitest, files: { "apps/web/test/calls.test.ts": testOf("usedCall") } });
      const run = runKnipScript(tree);
      expect(run.output).not.toMatch(/Configuration hints/);
      expect({ status: run.status, files: run.files, exports: exportsOf(run), deps: depsOf(run) }).toEqual({ status: 0, files: [], exports: [], deps: [] });
    },
    KNIP_TIMEOUT,
  );

  it(
    "揃った木では当たりが 0 件で、入口から使う書き出しは当たらない",
    () => {
      const run = runKnip(buildTree({ config }));
      expect(run.output).not.toMatch(/Configuration hints/);
      expect({ status: run.status, files: run.files, exports: exportsOf(run), deps: depsOf(run) }).toEqual({ status: 0, files: [], exports: [], deps: [] });
    },
    KNIP_TIMEOUT,
  );

  it(
    "使われない書き出しを 1 つ足すと当たる",
    () => {
      const run = runKnip(buildTree({ config, files: { "packages/contracts/src/internal.ts": `${BASE_FILES["packages/contracts/src/internal.ts"]}export const unusedCall = 3;\n` } }));
      expect(run.status).toBe(1);
      expect(exportsOf(run)).toEqual(["packages/contracts/src/internal.ts:unusedCall"]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "使われない依存を 1 つ足すと当たる",
    () => {
      const run = runKnip(
        buildTree({
          config,
          manifest: (dir, m) => (dir === "apps/api" ? { ...m, dependencies: { ...(m.dependencies as object), "left-pad": "1.3.0" } } : m),
        }),
      );
      expect(run.status).toBe(1);
      expect(depsOf(run)).toEqual(["apps/api/package.json:left-pad"]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "どこからも読まれないファイルを 1 つ足すと当たる",
    () => {
      const run = runKnip(buildTree({ config, files: { "apps/api/src/orphan.ts": "export const orphan = 1;\n" } }));
      expect(run.status).toBe(1);
      expect(run.files).toEqual(["apps/api/src/orphan.ts"]);
    },
    KNIP_TIMEOUT,
  );

  it(
    "使われない ignoreDependencies の行で誤りになる（設定の手掛かり）",
    () => {
      // 設定が除外の行を持たなくても確かめられるよう、使われない行を足した設定で打つ
      const tree = buildTree({ config });
      const infra = { ...config.workspaces.infra, ignoreDependencies: ["nd-unused-dependency"] };
      write(tree, "knip.jsonc", JSON.stringify(withWorkspace(config, "infra", infra)));
      const run = runKnip(tree);
      expect(run.status).toBe(1);
      expect(run.output).toMatch(/Configuration hints/);
    },
    KNIP_TIMEOUT,
  );

  it(
    "設定の入口を外すと、その入口のファイルがどこからも読まれないファイルとして当たる",
    () => {
      const withEntry = Object.entries(config.workspaces).filter(([, ws]) => (ws.entry ?? []).length > 0);
      expect(withEntry.length).toBeGreaterThan(0);
      for (const [dir, ws] of withEntry) {
        const { entry: _entry, ...rest } = ws;
        const tree = buildTree({ config, files: Object.fromEntries((ws.entry ?? []).map((e) => [join(dir, entryPath(e)), "export const entry = 1;\n"])) });
        write(tree, "knip.jsonc", JSON.stringify(withWorkspace(config, dir, rest)));
        const run = runKnip(tree);
        expect(run.status, dir).toBe(1);
        expect([...run.files].sort(), dir).toEqual((ws.entry ?? []).map((e) => join(dir, entryPath(e))).sort());
      }
    },
    KNIP_TIMEOUT,
  );
});
