// @vitest-environment node
import { resolve } from "node:path";
import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { readHelp } from "@nd-factory/contracts/help-docs";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { describe, expect, it } from "vitest";
import { findDummyLeaks, sampleValues } from "../scripts/check-dummy-free.ts";
import { stripExamples } from "../scripts/strip-examples-plugin.ts";

// ヘルプの文書は公開のリポジトリから通信で取るので、テストの時間の上限が掛からない、ファイルの読み込みの間に読む
const { bodies } = readHelp(resolve(import.meta.dirname, "../../.."));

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

  it("createDummyTransport の書き出しが残れば違反にする", () => {
    const client = (renderedExports: string[]) => [{ id: "/repo/packages/contracts/src/client.ts", renderedExports }];
    expect(findDummyLeaks(client(["createOperationClient"]), [])).toEqual([]);
    expect(findDummyLeaks(client(["createDummyTransport"]), [])).toEqual([expect.stringContaining("createDummyTransport")]);
  });
});

describe("操作の見本の値", () => {
  it("形に特徴のある文字列だけを照らす値にし、列挙の値や短い語は照らさない", () => {
    const values = sampleValues([{ normal: [{ ok: true, item: { state: "waiting", issues: ["acme/api#34"], at: "2026-01-02T00:00:00.000Z", title: "請求の API の承認" } }] }, null]);
    expect(values.sort()).toEqual(["2026-01-02T00:00:00.000Z", "acme/api#34", "請求の API の承認"].sort());
  });

  it("画像の種類は「/」を含んでも列挙の値なので照らさず、同じ見本のパスは照らす", () => {
    expect(sampleValues([{ path: "docs/mock/login.png", media_type: "image/png" }, { media_type: "image/webp" }])).toEqual(["docs/mock/login.png"]);
  });

  it("操作の見本は、本番の束に入るコネクタの宣言の文や URL と同じ値を使わない", () => {
    const declared = new Set(sampleValues(CONNECTORS));
    expect(declared.size).toBeGreaterThan(0);
    expect(sampleValues(OPERATIONS.map((op) => op.examples)).filter((value) => declared.has(value))).toEqual([]);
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

  it("ヘルプに載せる文書は、例のコードに操作の見本と同じ値を引用符で囲んで書かない", () => {
    const modules = [{ id: "/repo/apps/web/src/main.tsx", renderedExports: [] }];
    const files = Object.entries(bodies).map(([path, text]) => ({ path, text }));
    expect(files.length).toBeGreaterThan(0);
    const samples = sampleValues(OPERATIONS.map((op) => op.examples));
    expect(findDummyLeaks(modules, files, samples, Object.values(bodies).join("\n"))).toEqual([]);
  });

  it("見本を外すと、見本の値は null になり、最上位の定数は使われなければ落とせる形になる", () => {
    const out = stripExamples('const A = make("acme/api#34");\nexport const OPS = [def({ name: "x", examples: { normal: [A] } })];\n');
    expect(out).not.toContain("normal");
    expect(out).toContain("examples: null");
    expect(out.match(/@__PURE__/g)).toHaveLength(2);
  });
});
