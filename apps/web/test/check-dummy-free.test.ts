// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import type { Plugin } from "vite";
import { findDummyLeaks, type ModuleEntry, sampleValues } from "../scripts/check-dummy-free.ts";
import { moduleListPlugin } from "../scripts/module-list-plugin.ts";
import { stripExamples, stripExamplesPlugin } from "../scripts/strip-examples-plugin.ts";
import { DUMMY_MARK } from "../src/dummy/dummy-client.ts";

const SRC = resolve(import.meta.dirname, "../src");
const CLIENT = resolve(import.meta.dirname, "../../../packages/contracts/src/client.ts");
const OPERATIONS_INDEX = resolve(import.meta.dirname, "../../../packages/contracts/src/operations/index.ts");
const SAMPLES = sampleValues(OPERATIONS.map((op) => op.examples));

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

// 1 つの起点を最適化して本番の形で束ね、検査に渡す 2 つの入力を返す
async function bundle(source: string, plugins: Plugin[] = []): Promise<string[]> {
  dir = await mkdtemp(join(tmpdir(), "dummy-free-"));
  const entry = join(dir, "entry.ts");
  const list = join(dir, "modules.json");
  await writeFile(entry, source);
  const result = await build({
    configFile: false,
    root: dir,
    logLevel: "silent",
    mode: "production",
    plugins: [...plugins, moduleListPlugin(list)],
    build: { write: false, rollupOptions: { input: entry } },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => ("output" in r ? r.output : []));
  const files = outputs.map((o) => ({ path: o.fileName, text: o.type === "chunk" ? o.code : String(o.source) }));
  return findDummyLeaks(JSON.parse(await readFile(list, "utf8")) as ModuleEntry[], files, SAMPLES);
}

describe("findDummyLeaks", () => {
  it("違反が無ければ 0 件で、翻訳の文に connection があっても通る", () => {
    const modules = [{ id: "/repo/apps/web/src/main.tsx", renderedExports: [] }];
    expect(findDummyLeaks(modules, [{ path: "a.js", text: '"Check your connection"' }])).toEqual([]);
  });

  it("モジュールの一覧が空なら違反にする", () => {
    expect(findDummyLeaks([], [])).toHaveLength(1);
  });

  it("生成したダミーのデータが入れば違反にする", () => {
    const modules = [{ id: "/repo/packages/contracts/generated/dummy/users.get.json", renderedExports: [] }];
    expect(findDummyLeaks(modules, [])).toHaveLength(1);
  });

  it("本番の経路がダミーのクライアントを静的に読んで組むと、モジュールの一覧と目印で落ちる", { timeout: 30_000 }, async () => {
    const leaks = await bundle(
      `import { createDummyApp } from ${JSON.stringify(join(SRC, "dummy/dummy-client.ts"))};\ncreateDummyApp(new URL(location.href));\n`,
    );
    expect(leaks.some((l) => l.includes("dummy-client.ts"))).toBe(true);
    expect(leaks.some((l) => l.includes(DUMMY_MARK))).toBe(true);
  });

  it("本番の経路が createDummyTransport を直に呼ぶと、残った書き出しで落ちる", { timeout: 30_000 }, async () => {
    const leaks = await bundle(
      `import { createDummyTransport } from ${JSON.stringify(CLIENT)};\nObject.assign(window, { t: createDummyTransport });\n`,
    );
    expect(leaks).toEqual(expect.arrayContaining([expect.stringContaining("createDummyTransport")]));
  });
});

describe("操作の見本の値", () => {
  it("形に特徴のある文字列だけを照らす値にし、列挙の値や短い語は照らさない", () => {
    const values = sampleValues([{ normal: [{ ok: true, item: { state: "waiting", issues: ["acme/api#34"], at: "2026-01-02T00:00:00.000Z", title: "請求の API の承認" } }] }, null]);
    expect(values.sort()).toEqual(["2026-01-02T00:00:00.000Z", "acme/api#34", "請求の API の承認"].sort());
  });

  it("見本の値が文字列のリテラルの全体として成果物にあれば違反にし、文の一部なら通す", () => {
    const modules = [{ id: "/repo/apps/web/src/main.tsx", renderedExports: [] }];
    expect(findDummyLeaks(modules, [{ path: "a.js", text: "x=`acme/api#34`" }], ["acme/api#34"])).toEqual([expect.stringContaining("acme/api#34")]);
    expect(findDummyLeaks(modules, [{ path: "a.js", text: '"see acme/api#34 here"' }], ["acme/api#34"])).toEqual([]);
  });

  it("ヘルプの文書が「`」で囲んで書く表記は通し、ほかの引用符で囲んだ同じ値は違反にする", () => {
    const modules = [{ id: "/repo/apps/web/src/main.tsx", renderedExports: [] }];
    const prose = "設定は `.ndf/project.json` に書く";
    expect(findDummyLeaks(modules, [{ path: "a.js", text: JSON.stringify(prose) }], [".ndf/project.json"], prose)).toEqual([]);
    expect(findDummyLeaks(modules, [{ path: "a.js", text: JSON.stringify(prose) }], [".ndf/project.json"])).toHaveLength(1);
    expect(findDummyLeaks(modules, [{ path: "a.js", text: 'x=".ndf/project.json"' }], [".ndf/project.json"], prose)).toHaveLength(1);
  });

  it("見本を外すと、見本の値は null になり、最上位の定数は使われなければ落とせる形になる", () => {
    const out = stripExamples('const A = make("acme/api#34");\nexport const OPS = [def({ name: "x", examples: { normal: [A] } })];\n');
    expect(out).not.toContain("normal");
    expect(out).toContain("examples: null");
    expect(out.match(/@__PURE__/g)).toHaveLength(2);
  });

  it("操作の定義を読む本番の束は、見本を外すと見本の値を含まず、外さないと検査で落ちる", { timeout: 60_000 }, async () => {
    const entry = `import { OPERATIONS } from ${JSON.stringify(OPERATIONS_INDEX)};\nObject.assign(window, { ops: OPERATIONS });\n`;
    expect(await bundle(entry, [stripExamplesPlugin()])).toEqual([]);
    expect(await bundle(entry)).toEqual([expect.stringContaining("操作の見本の値")]);
  });
});
