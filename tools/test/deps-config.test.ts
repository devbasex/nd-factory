import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ICruiseOptions, type ICruiseResult, cruise } from "dependency-cruiser";
import extractDepcruiseOptions from "dependency-cruiser/config-utl/extract-depcruise-options";
import extractTSConfig from "dependency-cruiser/config-utl/extract-ts-config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { write } from "./support/temp-tree.ts";

// .dependency-cruiser.cjs の規則が、置き場の間の依存の向きに反する import を落とすことを確かめる（#1 の決定 2）。
// 一時の木に作り物のワークスペースを組み、設定のファイルのまま dependency-cruiser の API で照らす
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONFIG = join(ROOT, ".dependency-cruiser.cjs");
const CRUISE_DIRS = ["packages", "apps", "infra", "tools"];
// 一時の木を照らす 1 回は数秒かかるので、規則を 1 つずつ外して照らすテストに長めの時間を渡す
const CRUISE_TIMEOUT = 120_000;

/** 作り物のワークスペース（名前・置き場・package.json の exports） */
const WORKSPACES: { name: string; dir: string; exports: Record<string, string> }[] = [
  { name: "contracts", dir: "packages/contracts", exports: { "./schema": "./src/schema.ts", "./plans": "./src/plans.ts", "./client": "./src/client.ts" } },
  { name: "core", dir: "packages/core", exports: { "./*": "./src/*.ts" } },
  { name: "api", dir: "apps/api", exports: { "./handler": "./src/handler.ts" } },
  { name: "web", dir: "apps/web", exports: {} },
  { name: "infra", dir: "infra", exports: { "./stack": "./lib/stack.ts" } },
  { name: "tools", dir: "tools", exports: {} },
];

/** 作り物の npm のパッケージ（中身は使わない。解決した先が node_modules の下になることだけを使う） */
const NPM_PACKAGES = ["zod", "react", "react-dom", "@vitejs/plugin-react", "left-pad"];

/** 規則に当たらないファイル。違反の import の行き先と、許された依存の見本を兼ねる */
const ALLOWED_FILES: Record<string, string> = {
  "packages/contracts/src/schema.ts": 'import { z } from "zod";\nexport const schema = z;\n',
  "packages/contracts/src/plans.ts": 'import data from "../data/plans.json" with { type: "json" };\nexport const plans = data;\nexport type Plan = { name: string };\n',
  "packages/contracts/data/plans.json": '[{ "name": "acme-free" }]\n',
  "packages/contracts/src/client.ts": 'export const createOperationClient = () => null;\nexport type OperationClient = unknown;\n',
  // 送信の口は、形の正本の送り方を import できる（#92 の受け入れ条件 7）
  "apps/web/src/offline/api-transport.ts":
    'import { createOperationClient } from "@nd-factory/contracts/client";\nexport const createApiSender = () => createOperationClient;\nexport type ApiReply = unknown;\n',
  // 起動の組み立ては、送信の口を import できる（#92 の受け入れ条件 7）
  "apps/web/src/app/compose.ts": 'import { createApiSender } from "../offline/api-transport.ts";\nexport const compose = createApiSender;\n',
  "apps/web/src/offline/send.ts": 'export const createSender = () => null;\nexport type SendEvent = unknown;\n',
  "apps/web/src/app/operations.ts": 'import { createOperationClient } from "@nd-factory/contracts/client";\nimport { createApiSender } from "../offline/api-transport.ts";\nexport const routeClientOf = [createOperationClient, createApiSender];\n',
  // フロントは、ルートごとのクライアントの値と、送信の口の型だけを読める
  "apps/web/src/screens/ok-screen.ts": [
    'import { routeClientOf } from "../app/operations.ts";',
    'import type { ApiReply } from "../offline/api-transport.ts";',
    'import type { SendEvent } from "../offline/send.ts";',
    'import type { OperationClient } from "@nd-factory/contracts/client";',
    "export const screen = routeClientOf;",
    "export type T = [ApiReply, SendEvent, OperationClient];",
    "",
  ].join("\n"),
  "packages/core/src/clock.ts": "export const now = () => 0;\nexport type Now = () => number;\n",
  "packages/core/src/ids.ts": "export const id = () => \"id\";\n",
  "packages/core/src/redact.ts": "export const redact = (v: string) => v;\n",
  "packages/core/src/log.ts": "export const log = () => undefined;\n",
  "packages/core/src/sealed-code.ts": "export const sealCode = () => null;\n",
  "packages/core/src/ndf-setting.ts": "export const ndfSettingRefusal = () => null;\n",
  "packages/core/src/store.ts": 'import { schema } from "@nd-factory/contracts/schema";\nexport const store = schema;\nexport type Store = typeof schema;\n',
  "packages/core/src/usage-limit.ts": 'import { plans } from "@nd-factory/contracts/plans";\nimport type { Plan } from "../../contracts/src/plans.ts";\nexport const limit: unknown = plans;\nexport type P = Plan;\n',
  "packages/core/src/outbound.ts": "export const outbound = () => null;\n",
  "apps/api/src/handler.ts": 'import { store } from "@nd-factory/core/store";\nexport const handler = store;\nexport type Handler = typeof store;\n',
  "apps/web/src/main.ts": [
    'import { now } from "@nd-factory/core/clock";',
    'import { id } from "../../../packages/core/src/ids.ts";',
    'import { redact } from "@nd-factory/core/redact";',
    'import { log } from "@nd-factory/core/log";',
    'import { sealCode } from "@nd-factory/core/sealed-code";',
    'import { ndfSettingRefusal } from "@nd-factory/core/ndf-setting";',
    'import { schema } from "@nd-factory/contracts/schema";',
    'import { useState } from "react";',
    'import { createRoot } from "react-dom";',
    "export const app = [now, id, redact, log, sealCode, ndfSettingRefusal, schema, useState, createRoot];",
    "",
  ].join("\n"),
  "apps/web/vite.config.ts": 'import react from "@vitejs/plugin-react";\nexport default react;\n',
  "infra/lib/stack.ts": 'import { schema } from "@nd-factory/contracts/schema";\nexport const stack = schema;\nexport type Stack = typeof schema;\n',
  "tools/checks/src/check.ts": 'import { schema } from "@nd-factory/contracts/schema";\nexport const check = schema;\nexport type Check = typeof schema;\n',
};

type Violation = { rule: string; file: string; code: string; note: string };

/** 違反の並びに、当たる規則の名前を付ける */
function forRule(rule: string, cases: Omit<Violation, "rule">[]): Violation[] {
  return cases.map((v) => ({ ...v, rule }));
}

/** 規則ごとの違反。どのファイルも、その規則だけに 1 件当たる import を 1 つ持つ */
const VIOLATIONS: Violation[] = [
  ...forRule("contracts-depends-on-zod-only", [
    { file: "packages/contracts/src/bad-core-name.ts", code: 'import { now } from "@nd-factory/core/clock";\nexport const n = now;\n', note: "名前の import" },
    { file: "packages/contracts/src/bad-core-relative.ts", code: 'import { now } from "../../core/src/clock.ts";\nexport const n = now;\n', note: "相対のパスの import" },
    { file: "packages/contracts/src/bad-core-type.ts", code: 'import type { Now } from "@nd-factory/core/clock";\nexport type N = Now;\n', note: "型だけの import" },
    { file: "packages/contracts/src/bad-package.ts", code: 'import pad from "left-pad";\nexport const p = pad;\n', note: "zod の外のパッケージ" },
  ]),
  ...forRule("core-depends-on-contracts-only", [
    { file: "packages/core/src/bad-app-name.ts", code: 'import { handler } from "@nd-factory/api/handler";\nexport const h = handler;\n', note: "名前の import" },
    { file: "packages/core/src/bad-app-relative.ts", code: 'import { handler } from "../../../apps/api/src/handler.ts";\nexport const h = handler;\n', note: "相対のパスの import" },
    { file: "packages/core/src/bad-infra-type.ts", code: 'import type { Stack } from "@nd-factory/infra/stack";\nexport type S = Stack;\n', note: "型だけの import" },
  ]),
  ...forRule("apps-do-not-import-each-other", [
    { file: "apps/web/src/bad-api-name.ts", code: 'import { handler } from "@nd-factory/api/handler";\nexport const h = handler;\n', note: "名前の import" },
    { file: "apps/web/src/bad-api-relative.ts", code: 'import { handler } from "../../api/src/handler.ts";\nexport const h = handler;\n', note: "相対のパスの import" },
    { file: "apps/web/src/bad-api-type.ts", code: 'import type { Handler } from "@nd-factory/api/handler";\nexport type H = Handler;\n', note: "型だけの import" },
  ]),
  ...forRule("apps-do-not-import-infra-or-tools", [
    { file: "apps/api/src/bad-infra-name.ts", code: 'import { stack } from "@nd-factory/infra/stack";\nexport const s = stack;\n', note: "名前の import（infra）" },
    { file: "apps/api/src/bad-tools-relative.ts", code: 'import { check } from "../../../tools/checks/src/check.ts";\nexport const c = check;\n', note: "相対のパスの import（tools）" },
    { file: "apps/api/src/bad-infra-type.ts", code: 'import type { Stack } from "../../../infra/lib/stack.ts";\nexport type S = Stack;\n', note: "型だけの import" },
  ]),
  ...forRule("web-uses-browser-core-only", [
    { file: "apps/web/src/bad-store-name.ts", code: 'import { store } from "@nd-factory/core/store";\nexport const s = store;\n', note: "名前の import" },
    { file: "apps/web/src/bad-store-relative.ts", code: 'import { store } from "../../../packages/core/src/store.ts";\nexport const s = store;\n', note: "相対のパスの import" },
    { file: "apps/web/src/bad-store-type.ts", code: 'import type { Store } from "@nd-factory/core/store";\nexport type S = Store;\n', note: "型だけの import" },
    { file: "apps/web/src/bad-outbound.ts", code: 'import { outbound } from "@nd-factory/core/outbound";\nexport const o = outbound;\n', note: "外部の呼び出しの部品（outbound）の import" },
    { file: "apps/browser-extension/src/bad-store.ts", code: 'import { store } from "../../../packages/core/src/store.ts";\nexport const s = store;\n', note: "拡張機能からの import" },
  ]),
  ...forRule("infra-depends-on-contracts-only", [
    { file: "infra/lib/bad-api-name.ts", code: 'import { handler } from "@nd-factory/api/handler";\nexport const h = handler;\n', note: "名前の import" },
    { file: "infra/lib/bad-api-relative.ts", code: 'import { handler } from "../../apps/api/src/handler.ts";\nexport const h = handler;\n', note: "相対のパスの import" },
    { file: "infra/lib/bad-api-type.ts", code: 'import type { Handler } from "@nd-factory/api/handler";\nexport type H = Handler;\n', note: "型だけの import" },
    { file: "infra/lib/bad-core-name.ts", code: 'import { store } from "@nd-factory/core/store";\nexport const s = store;\n', note: "名前の import（packages/core）" },
    { file: "infra/lib/bad-core-type.ts", code: 'import type { Now } from "@nd-factory/core/clock";\nexport type N = Now;\n', note: "型だけの import（packages/core）" },
    { file: "infra/lib/bad-core-relative.ts", code: 'import { now } from "../../packages/core/src/clock.ts";\nexport const n = now;\n', note: "相対のパスの import（packages/core）" },
    { file: "infra/lib/bad-tools-relative.ts", code: 'import { check } from "../../tools/checks/src/check.ts";\nexport const c = check;\n', note: "相対のパスの import（tools）" },
  ]),
  ...forRule("tools-depends-on-contracts-only", [
    { file: "tools/checks/src/bad-core-name.ts", code: 'import { store } from "@nd-factory/core/store";\nexport const s = store;\n', note: "名前の import（packages/core）" },
    { file: "tools/checks/src/bad-api-relative.ts", code: 'import { handler } from "../../../apps/api/src/handler.ts";\nexport const h = handler;\n', note: "相対のパスの import（apps）" },
    { file: "tools/checks/src/bad-infra-type.ts", code: 'import type { Stack } from "@nd-factory/infra/stack";\nexport type S = Stack;\n', note: "型だけの import（infra）" },
  ]),
  ...forRule("react-only-in-web", [
    { file: "apps/api/src/bad-react.ts", code: 'import { useState } from "react";\nexport const u = useState;\n', note: "react" },
    { file: "infra/lib/bad-react-type.ts", code: 'import type { FC } from "react";\nexport type F = FC;\n', note: "型だけの import" },
    { file: "packages/core/src/bad-react-dom.ts", code: 'import { createRoot } from "react-dom";\nexport const c = createRoot;\n', note: "react-dom" },
    { file: "tools/checks/src/bad-plugin-react.ts", code: 'import react from "@vitejs/plugin-react";\nexport const r = react;\n', note: "@vitejs/plugin-react" },
  ]),
  ...forRule("screens-use-route-client-only", [
    { file: "apps/web/src/screens/bad-client-name.ts", code: 'import { createOperationClient } from "@nd-factory/contracts/client";\nexport const c = createOperationClient;\n', note: "汎用のクライアントの名前の import" },
    { file: "apps/web/src/screens/shared/bad-client-relative.ts", code: 'import { createOperationClient } from "../../../../../packages/contracts/src/client.ts";\nexport const c = createOperationClient;\n', note: "汎用のクライアントの相対のパスの import（フロントの下の置き場）" },
    { file: "apps/web/src/screens/bad-api-sender.ts", code: 'import { createApiSender } from "../offline/api-transport.ts";\nexport const s = createApiSender;\n', note: "API の送信の口" },
    { file: "apps/web/src/screens/bad-send.ts", code: 'import { createSender } from "../offline/send.ts";\nexport const s = createSender;\n', note: "送る列の送信" },
  ]),
  ...forRule("plan-values-only-in-usage-limit", [
    { file: "apps/api/src/bad-plans-name.ts", code: 'import { plans } from "@nd-factory/contracts/plans";\nexport const p = plans;\n', note: "名前の import（書き出し）" },
    { file: "packages/core/src/bad-plans-relative.ts", code: 'import { plans } from "../../contracts/src/plans.ts";\nexport const p = plans;\n', note: "相対のパスの import（判定のモジュールの外の core）" },
    { file: "apps/web/src/bad-plans-type.ts", code: 'import type { Plan } from "@nd-factory/contracts/plans";\nexport type P = Plan;\n', note: "型だけの import" },
    {
      file: "infra/lib/bad-plans-data.ts",
      code: 'import data from "../../packages/contracts/data/plans.json" with { type: "json" };\nexport const d = data;\n',
      note: "値のデータの import",
    },
  ]),
];

/** 一時の木の tsconfig.base.json の中身 */
const TSCONFIG_BASE = { compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, resolveJsonModule: true, noEmit: true } };

/** 一時の木の根へ tsconfig.base.json を書く */
function writeTsConfigBase(root: string): void {
  write(root, "tsconfig.base.json", JSON.stringify(TSCONFIG_BASE));
}

/** 作り物のワークスペースと npm のパッケージを組んだ一時の木を作る */
function buildTree(): string {
  const root = mkdtempSync(join(tmpdir(), "deps-config-"));
  writeTsConfigBase(root);
  for (const ws of WORKSPACES) {
    write(root, join(ws.dir, "package.json"), JSON.stringify({ name: `@nd-factory/${ws.name}`, type: "module", exports: ws.exports }));
    mkdirSync(join(root, "node_modules", "@nd-factory"), { recursive: true });
    symlinkSync(join(root, ws.dir), join(root, "node_modules", "@nd-factory", ws.name), "dir");
  }
  for (const name of NPM_PACKAGES) {
    const dir = join("node_modules", name);
    write(root, join(dir, "package.json"), JSON.stringify({ name, main: "index.js", types: "index.d.ts" }));
    write(root, join(dir, "index.js"), "module.exports = {};\n");
    write(root, join(dir, "index.d.ts"), "declare const value: unknown;\nexport default value;\nexport declare const z: unknown;\nexport declare const useState: unknown;\nexport declare const createRoot: unknown;\nexport type FC = unknown;\n");
  }
  for (const [path, content] of Object.entries(ALLOWED_FILES)) write(root, path, content);
  for (const v of VIOLATIONS) write(root, v.file, v.code);
  return root;
}

type Options = ICruiseOptions;

/** 設定の禁じる規則の並び */
const forbiddenOf = (opts: Options) => opts.ruleSet?.forbidden ?? [];

let tree: string;
let options: Options;

beforeAll(async () => {
  tree = buildTree();
  options = await extractDepcruiseOptions(CONFIG);
});

afterAll(() => {
  rmSync(tree, { recursive: true, force: true });
});

/** 根 `baseDir` の下の、設定が指す tsconfig（既定は tsconfig.base.json）を読む */
function tsConfigOf(baseDir: string, opts: Options): ReturnType<typeof extractTSConfig> {
  return extractTSConfig(join(baseDir, opts.tsConfig?.fileName ?? "tsconfig.base.json"));
}

/** 一時の木を照らし、違反を `from` のファイルごとの規則の名前の並びで返す */
async function cruiseTree(opts: Options): Promise<Map<string, string[]>> {
  const tsConfig = tsConfigOf(tree, opts);
  const { output } = await cruise(CRUISE_DIRS, { ...opts, baseDir: tree, validate: true }, {}, { tsConfig });
  const result = output as ICruiseResult;
  const byFile = new Map<string, string[]>();
  for (const v of result.summary.violations) {
    byFile.set(v.from, [...(byFile.get(v.from) ?? []), v.rule.name]);
  }
  return byFile;
}

const RULE_NAMES = [...new Set(VIOLATIONS.map((v) => v.rule))];

describe("受け入れ条件 1・4・7: .dependency-cruiser.cjs の依存の向き（決定 2）", () => {
  let hits: Map<string, string[]>;

  beforeAll(async () => {
    hits = await cruiseTree(options);
  }, CRUISE_TIMEOUT);

  it("設定のすべての規則に、このテストの違反がある", () => {
    expect(forbiddenOf(options).map((r) => r.name).sort()).toEqual([...RULE_NAMES].sort());
  });

  it("型だけの import を数え、node_modules を辿らない", () => {
    expect(options.tsPreCompilationDeps).toBe(true);
    expect(options.doNotFollow).toEqual({ path: "node_modules" });
  });

  it("許された依存（形の正本から zod・core から形の正本・フロントから clock 等と react・判定のモジュールから料金プランの値）には当たらない", () => {
    for (const path of Object.keys(ALLOWED_FILES)) {
      expect(hits.get(path) ?? [], path).toEqual([]);
    }
  });

  for (const v of VIOLATIONS) {
    it(`${v.rule}: ${v.note}（${v.file}）で、その規則の誤りが 1 件だけ出る`, () => {
      expect(hits.get(v.file) ?? [], v.file).toEqual([v.rule]);
    });
  }

  for (const rule of RULE_NAMES) {
    it(
      `${rule} を消した設定では、その違反が出なくなる`,
      async () => {
        const without = await cruiseTree({
          ...options,
          ruleSet: { ...options.ruleSet, forbidden: forbiddenOf(options).filter((r) => r.name !== rule) },
        });
        for (const v of VIOLATIONS.filter((x) => x.rule === rule)) {
          expect(without.get(v.file) ?? [], v.file).toEqual([]);
        }
      },
      CRUISE_TIMEOUT,
    );
  }

  it(
    "型だけの import を数えない設定では、型だけの import の違反が出なくなる",
    async () => {
      const without = await cruiseTree({ ...options, tsPreCompilationDeps: false });
      const typeOnly = VIOLATIONS.filter((v) => v.code.startsWith("import type "));
      expect(typeOnly.length).toBeGreaterThan(0);
      for (const v of typeOnly) {
        expect(without.get(v.file) ?? [], v.file).toEqual([]);
      }
    },
    CRUISE_TIMEOUT,
  );
});

/** 料金プランの値の規則が禁じる先の正規表現 */
function planValuePattern(opts: Options): RegExp {
  const rule = forbiddenOf(opts).find((r) => r.name === "plan-values-only-in-usage-limit");
  const to = rule !== undefined && "to" in rule ? rule.to : undefined;
  const path = to !== undefined && "path" in to ? to.path : undefined;
  if (typeof path !== "string") throw new Error("plan-values-only-in-usage-limit の to.path が 1 つの正規表現でない");
  return new RegExp(path);
}

/** 置き場の下のファイル（node_modules の外）を、リポジトリの根からのパスで返す */
function listFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => relative(ROOT, join(e.parentPath, e.name)))
    .filter((f) => !f.split("/").includes("node_modules"));
}

/** eslint.config.js の書き出しのうち、料金プランの書き出しの名前と、それを必須にしたか */
type PlanExportModule = { PLAN_EXPORT: string; PLAN_EXPORT_REQUIRED: boolean };
// 式で組んだ指定子の import は型を持たないので、このテストが読む形で受ける
const { PLAN_EXPORT, PLAN_EXPORT_REQUIRED } = (await import(pathToFileURL(join(ROOT, "eslint.config.js")).href)) as PlanExportModule;

const CONTRACTS_NAME = "@nd-factory/contracts";

/** 料金プランの書き出しの名前（`@nd-factory/contracts/<鍵>`）から、`packages/contracts` の `exports` の鍵を読む */
function planExportKey(name: string): string {
  if (!name.startsWith(`${CONTRACTS_NAME}/`) || name.length === CONTRACTS_NAME.length + 1) {
    throw new Error(`料金プランの書き出し ${name} が ${CONTRACTS_NAME} の下の名前でない`);
  }
  return `.${name.slice(CONTRACTS_NAME.length)}`;
}

/** ESLint が読む料金プランの書き出しの、`packages/contracts` の `exports` の鍵 */
const PLAN_EXPORT_KEY = planExportKey(PLAN_EXPORT);

/** 料金プランの値のファイルらしいもの（名前に plan を含むファイルと exports の料金プランの鍵の行き先）のうち、規則の外のもの */
function planFilesOutsideRule(files: string[], exportsField: Record<string, unknown>, pattern: RegExp, key = PLAN_EXPORT_KEY): string[] {
  const candidates = files.filter((f) => /plan/i.test(posix.basename(f)));
  const target = exportsField[key];
  if (typeof target === "string") candidates.push(posix.join("packages/contracts", target));
  return [...new Set(candidates)].filter((f) => !pattern.test(f));
}

/** `baseDir` の `packages/contracts` の package.json の `exports`（無ければ undefined） */
function contractsExportsOf(baseDir: string): Record<string, unknown> | undefined {
  const manifest = JSON.parse(readFileSync(join(baseDir, "packages/contracts/package.json"), "utf8")) as { exports?: Record<string, unknown> };
  return manifest.exports;
}

/**
 * 料金プランの書き出しの行き先から実際に読み込む値のファイルのうち、規則の外のもの。値のファイルは、行き先そのものと、
 * 行き先から辿れる `packages/contracts` の JSON と、その JSON へ至る途中のモジュール（値を出し直す）。名前によらない。
 * 書き出しの鍵が無いとき、`required` が偽（#29 の前）なら照らさずに空を返し、真なら例外を投げる
 */
async function planValuesOutsideRule(
  baseDir: string,
  opts: Options,
  pattern: RegExp,
  { key = PLAN_EXPORT_KEY, required = PLAN_EXPORT_REQUIRED }: { key?: string; required?: boolean } = {},
): Promise<string[]> {
  const target = contractsExportsOf(baseDir)?.[key];
  if (target === undefined) {
    if (required) throw new Error(`packages/contracts の exports に料金プランの書き出しの鍵 ${key} が無い`);
    return [];
  }
  if (typeof target !== "string") throw new Error(`packages/contracts の exports の ${key} が 1 つのパスでない`);
  const entry = posix.join("packages/contracts", target);
  const tsConfig = tsConfigOf(baseDir, opts);
  const { ruleSet: _rules, ...rest } = opts;
  const { output } = await cruise([entry], { ...rest, baseDir, validate: false }, {}, { tsConfig });
  const deps = new Map((output as ICruiseResult).modules.map((m) => [m.source, m.dependencies.map((d) => d.resolved)]));
  const inContracts = (f: string) => f.startsWith("packages/contracts/");
  const reachesValues = new Map<string, boolean>();
  const reaches = (f: string, seen: Set<string>): boolean => {
    const known = reachesValues.get(f);
    if (known !== undefined) return known;
    if (seen.has(f)) return false;
    seen.add(f);
    const result = f.endsWith(".json") || (deps.get(f) ?? []).filter(inContracts).some((d) => reaches(d, seen));
    reachesValues.set(f, result);
    return result;
  };
  const values = [entry, ...[...deps.keys()].filter((f) => inContracts(f) && f !== entry && reaches(f, new Set()))];
  return [...new Set(values)].filter((f) => !pattern.test(f));
}

/** 料金プランの書き出しだけを持つ作り物の形の正本の木を組む */
function buildPlanTree(files: Record<string, string>, exportsField: Record<string, string> = { "./plans": "./src/plans.ts" }): string {
  const root = mkdtempSync(join(tmpdir(), "deps-plans-"));
  writeTsConfigBase(root);
  write(root, "packages/contracts/package.json", JSON.stringify({ name: CONTRACTS_NAME, type: "module", exports: exportsField }));
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}

describe("受け入れ条件 4: 料金プランの値の規則がリポジトリの実際の配置を照らす（#29 への引き継ぎ）", () => {
  it("規則の外の名前（作り物）は見つかる", () => {
    const pattern = planValuePattern(options);
    expect(planFilesOutsideRule(["packages/contracts/data/pricing-plans.json", "packages/contracts/data/plans.json"], { "./plans": "./src/plan-values.ts" }, pattern, "./plans")).toEqual([
      "packages/contracts/data/pricing-plans.json",
      "packages/contracts/src/plan-values.ts",
    ]);
  });

  it(
    "書き出しの行き先が読む値のファイルが、名前に plan を含まない置き場へ移ると見つかる",
    async () => {
      const pattern = planValuePattern(options);
      const roots = [
        buildPlanTree({
          "packages/contracts/src/plans.ts": 'import data from "../data/pricing.json" with { type: "json" };\nexport const plans = data;\n',
          "packages/contracts/data/pricing.json": '[{ "name": "acme-free" }]\n',
        }),
        buildPlanTree({
          "packages/contracts/src/plans.ts": 'import { values } from "./pricing.ts";\nimport { names } from "./names.ts";\nexport const plans = { values, names };\n',
          "packages/contracts/src/pricing.ts": 'import data from "../data/pricing.json" with { type: "json" };\nexport const values = data;\n',
          "packages/contracts/src/names.ts": 'export const names = ["acme-free"] as const;\n',
          "packages/contracts/data/pricing.json": '[{ "name": "acme-free" }]\n',
        }),
      ];
      try {
        const fake = { key: "./plans", required: true };
        expect(await planValuesOutsideRule(roots[0]!, options, pattern, fake)).toEqual(["packages/contracts/data/pricing.json"]);
        // 値を出し直す途中のモジュールも値のファイルに数え、値に至らない名前のモジュールは数えない
        expect((await planValuesOutsideRule(roots[1]!, options, pattern, fake)).sort()).toEqual(["packages/contracts/data/pricing.json", "packages/contracts/src/pricing.ts"]);
      } finally {
        for (const r of roots) rmSync(r, { recursive: true, force: true });
      }
    },
    CRUISE_TIMEOUT,
  );

  it("書き出しの鍵は ESLint の料金プランの書き出しの名前から読む", () => {
    expect(PLAN_EXPORT_KEY).toBe(planExportKey(PLAN_EXPORT));
    expect(planExportKey("@nd-factory/contracts/pricing")).toBe("./pricing");
    expect(() => planExportKey("@nd-factory/pricing")).toThrow();
    expect(() => planExportKey("@nd-factory/contracts/")).toThrow();
  });

  it(
    "公開の名前を変えると、変えた鍵の行き先が読む名前に plan を含まない値のファイルが見つかる",
    async () => {
      const pattern = planValuePattern(options);
      const root = buildPlanTree(
        {
          "packages/contracts/src/pricing.ts": 'import data from "../data/pricing.json" with { type: "json" };\nexport const values = data;\n',
          "packages/contracts/data/pricing.json": '[{ "name": "acme-free" }]\n',
        },
        { "./pricing": "./src/pricing.ts" },
      );
      try {
        const key = planExportKey("@nd-factory/contracts/pricing");
        expect((await planValuesOutsideRule(root, options, pattern, { key, required: true })).sort()).toEqual([
          "packages/contracts/data/pricing.json",
          "packages/contracts/src/pricing.ts",
        ]);
        // 古い鍵のままでは何も照らさず、必須にした後は鍵が無いことで落ちる
        expect(await planValuesOutsideRule(root, options, pattern, { key: "./plans", required: false })).toEqual([]);
        await expect(planValuesOutsideRule(root, options, pattern, { key: "./plans", required: true })).rejects.toThrow(/\.\/plans/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    CRUISE_TIMEOUT,
  );

  it(
    "規則どおりの配置（作り物の木）では、書き出しの行き先が読む値のファイルはすべて規則の対象に入る",
    async () => {
      expect(await planValuesOutsideRule(tree, options, planValuePattern(options), { key: "./plans", required: true })).toEqual([]);
    },
    CRUISE_TIMEOUT,
  );

  it(
    "packages/contracts の料金プランの値のファイルは、すべて規則の対象に入る（ESLint の書き出しの名前の鍵で辿り、必須にした後は鍵が無いと落ちる）",
    async () => {
      const pattern = planValuePattern(options);
      const manifest = JSON.parse(readFileSync(join(ROOT, "packages/contracts/package.json"), "utf8")) as { exports?: Record<string, unknown> };
      const files = listFiles("packages/contracts").filter((f) => /^packages\/contracts\/(data|src)\//.test(f));
      expect(planFilesOutsideRule(files, manifest.exports ?? {}, pattern)).toEqual([]);
      expect(await planValuesOutsideRule(ROOT, options, pattern)).toEqual([]);
    },
    CRUISE_TIMEOUT,
  );
});
