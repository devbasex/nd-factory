import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildDummy,
  buildMcpTools,
  buildOpenApi,
  buildOperationSchemas,
  buildPending,
  buildReasons,
  buildInputFields,
  buildRoutes,
  checkAfter,
  checkExamples,
  edgeOf,
  examplesOf,
  fakeExamples,
} from "../scripts/artifacts.ts";
import { idOf } from "../src/ids.ts";
import { AFTER_ROWS, defineOperation, isPending, itemReasonsOf, itemWith, okItem, okList, type OperationDef, pendingShape, resultSchemaOf } from "../src/operation.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import { settingsSchema } from "../src/settings.ts";
import { awsAccountId, money } from "../src/values.ts";
import { FIXTURE_CREATE, FIXTURE_LIST, FIXTURE_OPERATIONS } from "./fixtures/operations.ts";
import {
  CREATED_COMMENT_IDS,
  FIXTURE_BOARD_LIST,
  FIXTURE_COMMENT_CREATE,
  FIXTURE_COMMENT_LIST,
  FIXTURE_REVIEW_ANSWER,
  FIXTURE_REVIEW_GET,
  FIXTURE_TEAM_LIST,
  NORMAL_COMMENT_IDS,
  PROJECT_A,
  PROJECT_B,
  REVIEW_FIELDS,
  REVIEW_ID,
  SCREEN_FIXTURE_OPERATIONS,
} from "./fixtures/screen-operations.ts";

const ALL: readonly OperationDef[] = [...OPERATIONS, ...FIXTURE_OPERATIONS];

// JSON Schema の値が参照のキーワード $ref を持つか。列挙値・定数などの値と、properties などの名前の鍵は $ref と見ない
const DATA_KEYWORDS = new Set(["enum", "const", "default", "examples", "example"]);
const NAME_MAP_KEYWORDS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
function hasRefKeyword(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.some(hasRefKeyword);
  if (schema === null || typeof schema !== "object") return false;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$ref") return true;
    if (DATA_KEYWORDS.has(key)) continue;
    if (NAME_MAP_KEYWORDS.has(key) && value !== null && typeof value === "object") {
      if (Object.values(value).some(hasRefKeyword)) return true;
      continue;
    }
    if (hasRefKeyword(value)) return true;
  }
  return false;
}

// JSON Schema の値が持つ $ref の参照先の文字列を集める。列挙値・定数などの値と、properties などの名前の鍵は $ref と見ない
function refsOf(schema: unknown, out: string[] = []): string[] {
  if (Array.isArray(schema)) {
    for (const value of schema) refsOf(value, out);
    return out;
  }
  if (schema === null || typeof schema !== "object") return out;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$ref") {
      if (typeof value === "string") out.push(value);
      continue;
    }
    if (DATA_KEYWORDS.has(key)) continue;
    if (NAME_MAP_KEYWORDS.has(key) && value !== null && typeof value === "object") {
      for (const inner of Object.values(value)) refsOf(inner, out);
      continue;
    }
    refsOf(value, out);
  }
  return out;
}

// components.schemas の roots から #/components/schemas/ の $ref をたどって届く名前（roots 自身は含めない）
const COMPONENT_REF = "#/components/schemas/";
function reachableComponents(schemas: Record<string, unknown>, roots: readonly string[]): Set<string> {
  const seen = new Set<string>(roots);
  const reached = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const name = queue.shift()!;
    for (const ref of refsOf(schemas[name])) {
      if (!ref.startsWith(COMPONENT_REF)) continue;
      const target = decodeURIComponent(ref.slice(COMPONENT_REF.length)).replaceAll("~1", "/").replaceAll("~0", "~");
      if (seen.has(target)) continue;
      seen.add(target);
      reached.add(target);
      queue.push(target);
    }
  }
  return reached;
}

// buildOpenApi の components.schemas のうち、再帰しない形（$defs の値に $ref を持たない形。z.toJSONSchema は再帰だけを $ref で出す）が $defs と同じ値か。
// 再帰する形が無ければ components.schemas の名前は problem と操作の名前だけ。再帰する形があるときは、zod-openapi が再帰を切り出す __schemaN のうち、
// 再帰する形から $ref をたどって届くものだけを余分に許し、再帰する形の値は照らさない。schemas は混入を照らすテストが差し替えるためのもの
function expectFlatSchemasMatchDefs(
  ops: readonly OperationDef[],
  schemas: Record<string, unknown> = buildOpenApi(ops).components?.schemas ?? {},
): void {
  const defs = buildOperationSchemas(ops).$defs;
  const names = ops.filter((op) => op.endpoint === "user").flatMap((op) => [`${op.name}.item`, `${op.name}.result`]);
  expect(Object.keys(defs)).toEqual(expect.arrayContaining(names));
  const flat = names.filter((name) => !hasRefKeyword(defs[name]));
  expect(flat.length).toBeGreaterThan(0);
  const expected = ["problem", ...names].sort();
  if (flat.length === names.length) {
    expect(Object.keys(schemas).sort()).toEqual(expected);
  } else {
    expect(Object.keys(schemas)).toEqual(expect.arrayContaining(expected));
    const recursive = names.filter((name) => !flat.includes(name));
    const reachable = reachableComponents(schemas, recursive);
    const extra = Object.keys(schemas).filter((name) => !expected.includes(name));
    for (const name of extra) {
      expect(name).toMatch(/^__schema\d+$/);
      expect(reachable.has(name), `${name} は再帰する形から $ref で届かない`).toBe(true);
    }
  }
  for (const name of flat) expect(schemas[name], name).toEqual(defs[name]);
}

describe("hasRefKeyword", () => {
  it.each([
    ["列挙値の $ref", { type: "string", enum: ["$ref"] }, false],
    ["定数の $ref", { const: { $ref: "#" } }, false],
    ["$ref という名前の項目", { type: "object", properties: { $ref: { type: "string" } }, required: ["$ref"] }, false],
    ["項目の値の $ref", { type: "object", properties: { $ref: { $ref: "#/$defs/a" } } }, true],
    ["配列の要素の $ref", { type: "array", items: { $ref: "#" } }, true],
    ["anyOf の中の $ref", { anyOf: [{ type: "null" }, { $ref: "#/$defs/a" }] }, true],
  ] as const)("%s は %s", (_label, schema, expected) => {
    expect(hasRefKeyword(schema)).toBe(expected);
  });
});

const UUID_V7 = "01935b4e-7c2a-7d10-8f3e-2b6f0c9a1d42";

// 見本を書いた操作。値の形と作り物の値の決まりを照らす
function withExamples(value: Record<string, unknown>): OperationDef {
  return defineOperation({
    name: "fixture_bills.update",
    features: ["F1"],
    access: "write",
    delegationKind: "manage",
    item: z.strictObject({ bill_id: idOf("prj") }),
    sameTarget: "item",
    result: okItem(z.strictObject({ bill_id: idOf("prj"), note: z.string(), budget: money })),
    examples: { normal: [{ ok: true, item: { bill_id: `prj_${UUID_V7}`, note: "ops@example.com 123456789012", budget: { amount_minor: 1, currency: "USD" }, ...value } }], edge: [] },
    owner: "#2",
  });
}

describe("checkExamples", () => {
  it("作り物の値だけの見本と生成した見本は問題 0", () => {
    expect(checkExamples([withExamples({}), ...FIXTURE_OPERATIONS, ...OPERATIONS])).toEqual([]);
  });

  it.each([
    ["通貨の無い金額", { budget: { amount_minor: 1 } }, "結果の形に合わない"],
    ["ghs_ の値", { note: "ghs_abcdefABCDEF0123" }, "github_app_token"],
    ["作り物でないメール", { note: "ops@corp.test" }, "example.com"],
    ["12 桁の別の数", { note: "acct 210987654321" }, "123456789012"],
  ])("%s で問題が出る", (_label, value, needle) => {
    const problems = checkExamples([withExamples(value)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ operation: "fixture_bills.update", scene: "normal", index: 0 });
    expect(problems[0]?.problem).toContain(needle);
  });

  it.each([
    ["最終の組がすべて数字の UUID", { note: `ntc_01935b4e-0000-7000-8000-123456789013` }],
    ["接頭辞の無い UUID", { note: "01935b4e-0000-7000-8000-210987654321" }],
    ["メンション", { note: "@acme/factory" }],
    ["版の付いた包み", { note: "pkg@1.2.3" }],
    ["末尾の句読点", { note: "ops@example.com." }],
    ["下位の域名", { note: "ops@mail.example.com" }],
    ["repo@ref", { note: "factory@main" }],
  ])("%s は作り物の値の決まりに当たらない", (_label, value) => {
    expect(checkExamples([withExamples(value)])).toEqual([]);
  });

  it.each([
    ["UUID の隣の 12 桁", { note: "01935b4e-0000-7000-8000-000000000000 acct 210987654321" }, "123456789012"],
    ["文の中の作り物でないメール", { note: "連絡は ops@corp.test まで。" }, "example.com"],
    ["作り物の域名に似た域名", { note: "ops@example.com.evil.test" }, "example.com"],
  ])("%s は問題が出る", (_label, value, needle) => {
    const problems = checkExamples([withExamples(value)]);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.problem).toContain(needle);
  });

  it.each([
    ["作り物でないメール", { note: "someone@corp.test" }, ["someone", "corp.test"]],
    ["12 桁の別の数", { note: "acct 210987654321" }, ["210987654321"]],
    ["形に合わない値", { note: "a" + "1".repeat(3), budget: { amount_minor: "210987654321", currency: "USD" } }, ["210987654321"]],
  ])("%s の診断は当たった値を含めない", (_label, value, secrets) => {
    const problems = checkExamples([withExamples(value)]);
    expect(problems.length).toBeGreaterThan(0);
    for (const p of problems) for (const secret of secrets) expect(p.problem).not.toContain(secret);
  });

  it("入力欄の判別値を見本名に替える前の値で照らし、診断に値を含めない", () => {
    const op = (value: string | number) => {
      const fields = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("plain") }), z.strictObject({ kind: z.literal(value) })]);
      return defineOperation({ ...FIXTURE_CREATE, name: "fixture_kinds.create", fields, item: itemWith(fields, { project_id: idOf("prj") }), owner: "#2" });
    };
    expect(checkExamples([op("ops@example.com")])).toEqual([]);
    for (const [value, needle] of [
      ["ops@corp.test", "example.com"],
      [210987654321, "123456789012"],
      ["ghs_abcdefABCDEF0123", "github_app_token"],
    ] as const) {
      const problems = checkExamples([op(value)]);
      expect(problems, String(value)).toEqual([expect.objectContaining({ operation: "fixture_kinds.create", scene: "schema.fields", index: 1 })]);
      expect(problems[0]?.problem).toContain(needle);
      expect(problems[0]?.problem).not.toContain(String(value));
    }
  });

  it("判別に使わない入力欄の定数と列挙値も照らし、診断に値を含めない", () => {
    const op = (fields: z.ZodType) =>
      defineOperation({ ...FIXTURE_CREATE, name: "fixture_kinds.create", fields: fields as never, item: itemWith(fields as never, { project_id: idOf("prj") }), owner: "#2" });
    expect(checkExamples([op(z.strictObject({ mode: z.literal("ops@example.com") }))])).toEqual([]);
    for (const [fields, value, needle] of [
      [z.strictObject({ mode: z.literal("ghs_abcdefABCDEF0123") }), "ghs_abcdefABCDEF0123", "github_app_token"],
      [z.strictObject({ mode: z.enum(["plain", "ops@corp.test"]) }), "ops@corp.test", "example.com"],
      [z.strictObject({ mode: z.literal(210987654321) }), "210987654321", "123456789012"],
    ] as const) {
      const problems = checkExamples([op(fields)]);
      expect(problems, value).toEqual([expect.objectContaining({ operation: "fixture_kinds.create", scene: "schema.fields" })]);
      expect(problems[0]?.problem).toContain(needle);
      expect(problems[0]?.problem).not.toContain(value);
    }
  });

  it("入力欄の名前と、説明・正規表現の文字列も照らし、診断に値を含めない", () => {
    const op = (fields: z.ZodType) =>
      defineOperation({ ...FIXTURE_CREATE, name: "fixture_kinds.create", fields: fields as never, item: itemWith(fields as never, { project_id: idOf("prj") }), owner: "#2" });
    expect(checkExamples([op(z.strictObject({ mode: z.string().describe("ops@example.com に送る") }))])).toEqual([]);
    for (const [fields, value, kind, needle] of [
      [z.strictObject({ ghs_abcdefABCDEF0123: z.string() }), "ghs_abcdefABCDEF0123", "形の項目名", "github_app_token"],
      [z.strictObject({ mode: z.string().describe("ops@corp.test に送る") }), "ops@corp.test", "形の文字列", "example.com"],
      [z.strictObject({ mode: z.string().regex(/^210987654321$/) }), "210987654321", "形の文字列", "123456789012"],
    ] as const) {
      const problems = checkExamples([op(fields)]);
      expect(problems.length, value).toBeGreaterThan(0);
      expect(problems[0]).toEqual(expect.objectContaining({ operation: "fixture_kinds.create", scene: "schema.fields" }));
      expect(problems[0]?.problem).toContain(kind);
      expect(problems[0]?.problem).toContain(needle);
      for (const p of problems) expect(p.problem).not.toContain(value);
    }
  });

  it(".meta() の example のオブジェクトの鍵と、拡張のメタデータの数も照らし、診断に値を含めない", () => {
    const op = (fields: z.ZodType) =>
      defineOperation({ ...FIXTURE_CREATE, name: "fixture_kinds.create", fields: fields as never, item: itemWith(fields as never, { project_id: idOf("prj") }), owner: "#2" });
    expect(checkExamples([op(z.strictObject({ mode: z.string().meta({ example: { "ops@example.com": 1 }, "x-account": 123456789012 }) }))])).toEqual([]);
    for (const [fields, value, kind, needle] of [
      [z.strictObject({ mode: z.string().meta({ example: { "ops@corp.test": 1 } }) }), "ops@corp.test", "形の欄の名前", "example.com"],
      [z.strictObject({ mode: z.string().meta({ "x-account": 210987654321 }) }), "210987654321", "形の文字列・数", "123456789012"],
    ] as const) {
      const problems = checkExamples([op(fields)]);
      expect(problems.length, value).toBeGreaterThan(0);
      expect(problems[0]).toEqual(expect.objectContaining({ operation: "fixture_kinds.create", scene: "schema.fields" }));
      expect(problems[0]?.problem).toContain(kind);
      expect(problems[0]?.problem).toContain(needle);
      for (const p of problems) expect(p.problem).not.toContain(value);
    }
  });

  it("JSON Schema に変換できない形を問題にし、診断に例外のメッセージ（形の ID）を含めない", () => {
    const id = "ghs_abcdefABCDEF0123";
    const fields = z.strictObject({ a: z.string().meta({ id }), b: z.int().meta({ id }) });
    const op = defineOperation({ ...FIXTURE_CREATE, name: "fixture_kinds.create", fields, item: itemWith(fields, { project_id: idOf("prj") }), owner: "#2" });
    const problems = checkExamples([op]);
    expect(problems).toContainEqual(expect.objectContaining({ operation: "fixture_kinds.create", scene: "schema.fields", index: 0, problem: "形を JSON Schema に変換できない（Error）" }));
    for (const p of problems) expect(p.problem).not.toContain(id);
  });

  it("空の場面の書いた見本も結果の形で照らす", () => {
    const op = defineOperation({ ...FIXTURE_LIST, name: "fixture_notes.list", examples: { empty: { ok: true, items: [] } }, owner: "#2" });
    expect(checkExamples([op])).toEqual([expect.objectContaining({ scene: "empty", index: 0 })]);
  });

  it("list・get でない操作に書いた empty も結果の形と作り物の値の決まりで照らす", () => {
    const written = (empty: unknown) => defineOperation({ ...FIXTURE_CREATE, name: "fixture_notes.create", examples: { empty }, owner: "#2" });
    const fine = { ok: true, item: { note_id: `ntc_${UUID_V7}`, version: 1, created_at: "2026-11-17T03:04:05Z" } };
    expect(checkExamples([written(fine)])).toEqual([]);
    expect(checkExamples([written({ ok: true, item: { version: 0 } })])).toEqual([expect.objectContaining({ scene: "empty", index: 0 })]);
    expect(checkExamples([written(null)])).toEqual([]);
  });

  it("見本のレコードのキーも照らし、診断にキーを含めない", () => {
    const op = (key: string) =>
      defineOperation({
        ...FIXTURE_CREATE,
        name: "fixture_flags.create",
        result: okItem(z.strictObject({ flags: z.record(z.string(), z.boolean()) })),
        examples: { normal: [{ ok: true, item: { flags: { [key]: true } } }], edge: [] },
        owner: "#2",
      });
    expect(checkExamples([op("ops@example.com")])).toEqual([]);
    for (const [key, needle] of [
      ["ops@corp.test", "example.com"],
      ["acct 210987654321", "123456789012"],
      ["ghs_abcdefABCDEF0123", "github_app_token"],
    ] as const) {
      const problems = checkExamples([op(key)]);
      expect(problems, key).toHaveLength(1);
      expect(problems[0]?.problem).toContain(needle);
      expect(problems[0]?.problem).not.toContain(key);
    }
  });
});

describe("fakeExamples", () => {
  it("同じ種で 2 回の生成が同じ値になり、どれも結果の形を通る", () => {
    const first = fakeExamples(FIXTURE_CREATE);
    expect(fakeExamples(FIXTURE_CREATE)).toEqual(first);
    expect(first.normal).toHaveLength(3);
    expect(first.edge).toHaveLength(2);
    for (const v of [...first.normal, ...first.edge]) expect(resultSchemaOf(FIXTURE_CREATE).safeParse(v).success).toBe(true);
  });

  it("境目の見本は文字列を上限の長さに、数を端に寄せる", () => {
    const edge = fakeExamples(FIXTURE_LIST).edge[0] as { items: Array<{ title: string }> };
    expect(edge.items.length).toBeGreaterThan(0);
    for (const it of edge.items) expect(it.title).toHaveLength(200);
    const [upper, lower] = fakeExamples(FIXTURE_CREATE).edge as Array<{ item: { version: number } }>;
    expect(upper?.item.version).toBe(Number.MAX_SAFE_INTEGER);
    expect(lower?.item.version).toBe(1);
    const [, shortest] = fakeExamples(FIXTURE_LIST).edge as Array<{ items: unknown[] }>;
    expect(shortest?.items).toEqual([]);
  });

  it("1024 字を超える上限の文字列も上限の長さにする", () => {
    const op = defineOperation({ ...FIXTURE_CREATE, name: "fixture_texts.create", result: okItem(z.strictObject({ body: z.string().max(2000), short: z.string().min(3).max(5) })), examples: null, owner: "#2" });
    const [upper, lower] = fakeExamples(op).edge as Array<{ item: { body: string; short: string } }>;
    expect(upper?.item.body).toHaveLength(2000);
    expect(upper?.item.short).toHaveLength(5);
    expect(lower?.item.body).toHaveLength(0);
    expect(lower?.item.short).toHaveLength(3);
    expect(checkExamples([op])).toEqual([]);
  });

  it("メール・アカウント ID・接頭辞は作り物の値だけを生成し、見本の上書きなしで照らしを通る", () => {
    const op = defineOperation({
      ...FIXTURE_CREATE,
      name: "fixture_accounts.create",
      result: okItem(
        z.strictObject({ mail: z.email(), mails: z.array(z.email()).max(3), account_id: awsAccountId, prefix: settingsSchema.shape.prefix, note: z.string().max(10).optional() }),
      ),
      examples: null,
      owner: "#2",
    });
    const { normal, edge } = fakeExamples(op);
    for (const v of [...normal, ...edge] as Array<{ item: { mail: string; mails: string[]; account_id: string; prefix: string } }>) {
      expect(v.item.mail).toBe("ops@example.com");
      for (const m of v.item.mails) expect(m).toBe("ops@example.com");
      expect(v.item.account_id).toBe("123456789012");
      expect(v.item.prefix).toBe("acme");
    }
    expect(checkExamples([op])).toEqual([]);
  });
});

describe("再帰する形の作り物の値", () => {
  type Node = { mail: string; account_id: string; children: Node[] };
  const byGetter: z.ZodType<Node> = z.strictObject({
    mail: z.email(),
    account_id: awsAccountId,
    get children() {
      return z.array(byGetter).max(1);
    },
  });
  const lazyNode: z.ZodType<Node> = z.lazy(() => z.strictObject({ mail: z.email(), account_id: awsAccountId, children: z.array(lazyNode).max(1) }));

  // 木をたどり、深さとメール・アカウント ID の値を集める
  function walk(n: Node, depth = 1, out = { depth: 0, mails: new Set<string>(), ids: new Set<string>() }) {
    out.depth = Math.max(out.depth, depth);
    out.mails.add(n.mail);
    out.ids.add(n.account_id);
    for (const c of n.children) walk(c, depth + 1, out);
    return out;
  }

  it.each([
    ["shape の getter", byGetter],
    ["z.lazy", lazyNode],
  ] as const)("%s で循環して戻った深い層もメールとアカウント ID が作り物の値", (_label, node) => {
    const op = defineOperation({ ...FIXTURE_CREATE, name: "fixture_trees.create", result: okItem(z.strictObject({ root: node })), examples: null, owner: "#2" });
    const { normal, edge } = fakeExamples(op);
    const seen = [...normal, ...edge].map((v) => walk((v as { item: { root: Node } }).item.root));
    expect(Math.max(...seen.map((s) => s.depth))).toBeGreaterThan(3);
    for (const s of seen) {
      expect([...s.mails]).toEqual(["ops@example.com"]);
      expect([...s.ids]).toEqual(["123456789012"]);
    }
    expect(checkExamples([op])).toEqual([]);
  });
});

describe("edgeOf", () => {
  const never = () => {
    throw new Error("fallback を呼ばない");
  };
  it.each([
    [{ min: 5, multipleOf: 3 }, "upper", 6],
    [{ min: 5, multipleOf: 3 }, "lower", 6],
    [{ max: 10, multipleOf: 3 }, "upper", 9],
    [{ max: 10, multipleOf: 3 }, "lower", 9],
    [{ min: 5, max: 10, multipleOf: 3 }, "upper", 9],
    [{ min: 5, max: 10, multipleOf: 3 }, "lower", 6],
    [{ min: -7, max: 7 }, "upper", 7],
    [{ min: -7, max: 7 }, "lower", -7],
  ] as const)("%o の %s の端は %d で、範囲と倍数を守る", (opts, side, expected) => {
    expect(edgeOf(opts, side, never)).toBe(expected);
  });

  it("端の無いときは fallback", () => {
    expect(edgeOf(undefined, "upper", () => 42)).toBe(42);
  });

  it.each([
    [{ min: 0.1, max: 0.3, multipleOf: 0.1 }, "upper", 0.3],
    [{ min: 0.1, max: 0.3, multipleOf: 0.1 }, "lower", 0.1],
    [{ min: 0.15, max: 0.35, multipleOf: 0.1 }, "upper", 0.3],
    [{ min: 0.15, max: 0.35, multipleOf: 0.1 }, "lower", 0.2],
    [{ min: 0, max: 0.7, multipleOf: 0.01 }, "upper", 0.7],
    [{ max: 1.1, multipleOf: 0.2 }, "upper", 1],
    [{ min: 1.5e-101, max: 3.5e-101, multipleOf: 1e-101 }, "upper", 3e-101],
    [{ min: 1.5e-101, max: 3.5e-101, multipleOf: 1e-101 }, "lower", 2e-101],
  ] as const)("小数の倍数 %o の %s の端は %d（端そのものが倍数なら端）", (opts, side, expected) => {
    const v = edgeOf(opts, side, never);
    expect(v).toBe(expected);
    expect(z.number().multipleOf(opts.multipleOf).safeParse(v).success).toBe(true);
  });

  it.each(["upper", "lower"] as const)("非正規化数の倍数の %s の端も範囲と倍数を守る", (side) => {
    const step = 1.5e-323;
    const opts = { min: 99 * step, max: 100 * step + Number.MIN_VALUE, multipleOf: step };
    const v = edgeOf(opts, side, never);
    expect(v).toBeGreaterThanOrEqual(opts.min);
    expect(v).toBeLessThanOrEqual(opts.max);
    expect(z.number().multipleOf(step).safeParse(v).success).toBe(true);
  });

  it("小数の倍数の数の形は、上の端と下の端が上限・下限そのもの", () => {
    const op = defineOperation({ ...FIXTURE_CREATE, name: "fixture_ratios.create", result: okItem(z.strictObject({ r: z.number().min(0.1).max(0.3).multipleOf(0.1) })), examples: null, owner: "#2" });
    const [upper, lower] = fakeExamples(op).edge as Array<{ item: { r: number } }>;
    expect(upper?.item.r).toBe(0.3);
    expect(lower?.item.r).toBe(0.1);
    expect(checkExamples([op])).toEqual([]);
  });

  it("下限と倍数だけの数の形は、下の端の見本が形を通る", () => {
    const op = defineOperation({ ...FIXTURE_CREATE, name: "fixture_steps.create", result: okItem(z.strictObject({ n: z.int().min(5).multipleOf(3) })), examples: null, owner: "#2" });
    const [, lower] = fakeExamples(op).edge as Array<{ item: { n: number } }>;
    expect(lower?.item.n).toBe(6);
    expect(checkExamples([op])).toEqual([]);
  });
});

describe("要素の追加の項目", () => {
  const op = (item: z.ZodObject, name: string) =>
    defineOperation({ ...FIXTURE_CREATE, name, item, result: okItem(z.strictObject({ a: z.string() })), examples: null, owner: "#2" });
  const loose = op(z.object({ a: z.string() }), "fixture_loose.create");
  const strict = op(z.strictObject({ a: z.string() }), "fixture_strict.create");
  const ops = [loose, strict];
  const ajv = new Ajv2020({ strict: true, validateFormats: false });
  ajv.addSchema(buildOperationSchemas(ops), "ops");
  const openapi = buildOpenApi(ops).components?.schemas ?? {};

  it.each([
    [loose, true],
    [strict, false],
  ] as const)("%s は Zod・operations.schema.json・OpenAPI で合否が同じ", (target, accepts) => {
    const value = { a: "x", extra: 1 };
    const byJsonSchema = ajv.getSchema(`ops#/$defs/${target.name}.item`);
    const byOpenApi = new Ajv2020({ strict: false, validateFormats: false }).compile(openapi[`${target.name}.item`] as object);
    expect((target.item as z.ZodType).safeParse(value).success).toBe(accepts);
    expect(byJsonSchema?.(value)).toBe(accepts);
    expect(byOpenApi(value)).toBe(accepts);
  });
});

describe("buildMcpTools", () => {
  const tools = buildMcpTools(ALL, buildOperationSchemas(ALL));

  it("人だけの操作と受け口 user でない操作が無く、道具の順が操作の表の順", () => {
    const expected = ALL.filter((op) => op.endpoint === "user" && op.humanOnly !== "always").map((op) => op.name);
    expect(tools.map((t) => t.name)).toEqual(expected);
    expect(tools.some((t) => t.name === "projects.create")).toBe(false);
    expect(tools.some((t) => t.name.startsWith("machine."))).toBe(false);
  });

  it("全部か無かの操作の maxItems と注記", () => {
    const create = tools.find((t) => t.name === "fixture_notes.create");
    expect(create?.inputSchema).toEqual({
      type: "object",
      properties: { items: { type: "array", minItems: 1, maxItems: 2, items: buildOperationSchemas(ALL).$defs["fixture_notes.create.item"] } },
      required: ["items"],
    });
    expect(create?.annotations).toEqual({ readOnlyHint: false, idempotentHint: true, destructiveHint: false });
    const list = tools.find((t) => t.name === "fixture_notes.list");
    expect(list?.inputSchema).toMatchObject({ properties: { items: { maxItems: 100 } } });
    expect(list?.annotations.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "repositories.remove")?.annotations.destructiveHint).toBe(true);
    expect(list?.outputSchema).toEqual({ type: "array", items: buildOperationSchemas(ALL).$defs["fixture_notes.list.result"] });
  });
});

describe("自分へ戻る形の $ref", () => {
  type Node = { name: string; children: Node[] };
  const node: z.ZodType<Node> = z.strictObject({
    name: z.string(),
    get children() {
      return z.array(node);
    },
  });
  // 要素は自分へ戻る形（"#"）、結果は共有した形（"#/$defs/__schema0"）を参照する
  const tree = z.strictObject({ root: node, again: node.optional() });
  const op = defineOperation({
    ...FIXTURE_CREATE,
    name: "fixture_trees.create",
    item: node as unknown as z.ZodObject,
    result: okItem(tree),
    examples: null,
    owner: "#2",
  });
  const doc = buildOperationSchemas([op]);
  const good = { name: "a", children: [{ name: "b", children: [] }] };
  const bad = { name: "a", children: [{ name: "b", children: [{ name: 1, children: [] }] }] };

  it("operations.schema.json の要素と結果が自分の $defs の場所を根に参照し、深い層まで照らす", () => {
    const ajv = new Ajv2020({ strict: true, validateFormats: false });
    ajv.addSchema(doc, "ops");
    const item = ajv.getSchema("ops#/$defs/fixture_trees.create.item");
    const result = ajv.getSchema("ops#/$defs/fixture_trees.create.result");
    expect(item?.(good)).toBe(true);
    expect(item?.(bad)).toBe(false);
    expect(result?.({ ok: true, item: { root: good, again: good } })).toBe(true);
    expect(result?.({ ok: true, item: { root: good, again: bad } })).toBe(false);
    expect(JSON.stringify(doc)).not.toContain('"$ref":"#"');
  });

  // zod-openapi は再帰を components.schemas の __schemaN へ切り出すため、値は $defs と一致しない。一致の照らしは再帰しない形に限り、ここでは参照が解けて合否が Zod と同じことを照らす
  it("openapi.json の components.schemas は参照が解け、要素と結果を深い層まで Zod と同じ合否で照らす", () => {
    const schemas = buildOpenApi([op]).components?.schemas ?? {};
    expect(JSON.stringify(schemas)).toContain('"$ref":"#/components/schemas/');
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    ajv.addSchema({ components: { schemas } }, "oa");
    const item = ajv.getSchema("oa#/components/schemas/fixture_trees.create.item");
    const result = ajv.getSchema("oa#/components/schemas/fixture_trees.create.result");
    expect(item?.(good)).toBe(true);
    expect(item?.(bad)).toBe(false);
    expect(result?.({ ok: true, item: { root: good, again: good } })).toBe(true);
    expect(result?.({ ok: true, item: { root: good, again: bad } })).toBe(false);
    expect((node as z.ZodType).safeParse(bad).success).toBe(false);
  });

  it("再帰する形を操作の表に足しても、再帰しない形の $defs との一致の照らしは通る", () => {
    expectFlatSchemasMatchDefs([...ALL, op]);
  });

  it("再帰する形から $ref で届かない __schemaN が混じると、一致の照らしが落ちる", () => {
    const schemas = buildOpenApi([...ALL, op]).components?.schemas ?? {};
    expect(Object.keys(schemas).some((name) => /^__schema\d+$/.test(name))).toBe(true);
    expect(() => expectFlatSchemasMatchDefs([...ALL, op], { ...schemas, __schema999: { type: "string" } })).toThrow(/__schema999/);
  });

  it("MCP の道具の outputSchema は単独の文書として参照が解ける", () => {
    const [tool] = buildMcpTools([op], doc);
    const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(tool!.outputSchema);
    expect(validate([{ ok: true, item: { root: good } }])).toBe(true);
    expect(validate([{ ok: true, item: { root: bad } }])).toBe(false);
  });
});

describe("buildOpenApi", () => {
  const doc = buildOpenApi(ALL);

  // 再帰する形は zod-openapi が components.schemas の __schemaN へ切り出し一致しないため、「自分へ戻る形の $ref」で参照の解けと合否を照らす
  it("OpenAPI 3.1.1 で、再帰しない形の components.schemas の各値が operations.schema.json の同じ名前の $defs と一致する（zod-openapi と z.toJSONSchema の差を拾う）", () => {
    expect(doc.openapi).toBe("3.1.1");
    expectFlatSchemasMatchDefs(ALL);
  });

  it("受け口 user の操作だけを POST で持ち、形の未定は not の形", () => {
    expect(Object.keys(doc.paths ?? {})).toEqual(ALL.filter((op) => op.endpoint === "user").map((op) => op.route));
    expect(doc.paths?.["/v1/issue_requests/create"]?.post?.operationId).toBe("issue_requests.create");
    expect(doc.components?.schemas?.["issue_requests.create.item"]).toEqual({ not: {} });
    expect(doc.components?.securitySchemes?.bearer).toEqual({ type: "http", scheme: "bearer" });
  });

  it("各操作の POST に、操作の定義の同じ対象の決まりを x-same-target で載せる（#111）", () => {
    const users = ALL.filter((op) => op.endpoint === "user");
    for (const op of users) {
      const post = (doc.paths?.[op.route]?.post ?? {}) as Record<string, unknown>;
      expect(post["x-same-target"], op.name).toEqual(op.sameTarget);
    }
    const sameTargetOf = (route: string) => (doc.paths?.[route]?.post as Record<string, unknown> | undefined)?.["x-same-target"];
    expect(sameTargetOf("/v1/logins/delete")).toEqual(["idp", "subject"]);
    expect(sameTargetOf("/v1/projects/create")).toBe("item");
  });
});

describe("buildDummy", () => {
  it("list の空・get の 404・理由のコードごとの失敗。どの値も結果の zod を通る", () => {
    for (const op of FIXTURE_OPERATIONS) {
      const doc = buildDummy(op);
      expect(doc).not.toBeNull();
      if (doc === null) continue;
      expect(doc.failures.map((f) => [f.reason, f.status])).toEqual(itemReasonsOf(op).map((r) => [r.code, r.status]));
      const schema = resultSchemaOf(op);
      for (const v of [...doc.normal, ...doc.edge, ...doc.failures]) expect(schema.safeParse(v).success).toBe(true);
      if (doc.empty !== null) expect(schema.safeParse(doc.empty).success).toBe(true);
    }
    expect(buildDummy(FIXTURE_LIST)?.empty).toEqual({ ok: true, items: [], next_cursor: null });
    expect(buildDummy(FIXTURE_CREATE)?.empty).toBeNull();
    const get = defineOperation({
      ...FIXTURE_LIST,
      name: "fixture_notes.get",
      order: null,
      result: okItem(z.strictObject({ note_id: idOf("ntc"), title: z.string().min(1).max(200) })),
      examples: null,
      owner: "#2",
    });
    expect(buildDummy(get)?.empty).toEqual({ ok: false, status: 404, reason: "not_found" });
  });

  it("封筒が items・next_cursor のほかに必須の項目を持つ list は、examples.empty を書かなければ問題になり、書けばそれを使う", () => {
    const answers = defineOperation({
      name: "machine.fixture_answers.list",
      endpoint: "machine",
      access: "write",
      item: z.strictObject({ part_id: z.string() }),
      sameTarget: "item",
      result: okList(z.strictObject({ answer_id: z.string() })).extend({ total: z.int().min(0), delivered_seqs: z.array(z.int().min(0)) }),
      owner: "#2",
    });
    // 正常の見本の total や delivered_seqs を写さない（items: [] と食い違う値を空の見本に入れない）
    expect(buildDummy(answers)?.empty).toEqual({ ok: true, items: [], next_cursor: null });
    const problems = checkExamples([answers]);
    expect(problems.some((p) => p.scene === "empty" && p.problem.includes("examples.empty"))).toBe(true);
    const written = defineOperation({ ...answers, examples: { empty: { ok: true, items: [], next_cursor: null, total: 0, delivered_seqs: [3] } }, owner: "#2" });
    expect(examplesOf(written).empty).toEqual({ ok: true, items: [], next_cursor: null, total: 0, delivered_seqs: [3] });
    expect(checkExamples([written])).toEqual([]);
  });

  it("examples.empty を求める診断は、足した必須の項目の名前を含めない", () => {
    const op = defineOperation({
      name: "machine.fixture_contacts.list",
      endpoint: "machine",
      access: "write",
      item: z.strictObject({ part_id: z.string() }),
      sameTarget: "item",
      result: okList(z.strictObject({ contact_id: z.string() })).extend({ "ops@corp.test": z.int().min(0) }),
      owner: "#2",
    });
    const problems = checkExamples([op]);
    expect(problems.some((p) => p.scene === "empty" && p.problem.includes("examples.empty"))).toBe(true);
    for (const p of problems) expect(p.problem).not.toContain("corp.test");
  });

  it("省ける項目だけを足した list の封筒は、examples.empty なしで空の一覧が形を通る", () => {
    const list = defineOperation({
      name: "machine.fixture_pages.list",
      endpoint: "machine",
      access: "write",
      item: z.strictObject({ part_id: z.string() }),
      sameTarget: "item",
      result: okList(z.strictObject({ page_id: z.string() })).extend({ total: z.int().min(0).optional() }),
      owner: "#2",
    });
    expect(buildDummy(list)?.empty).toEqual({ ok: true, items: [], next_cursor: null });
    expect(checkExamples([list])).toEqual([]);
  });

  it("list・get でない操作に書いた empty は、その値をダミーの空の場面に置く", () => {
    const empty = { ok: true, item: { note_id: `ntc_${UUID_V7}`, version: 1, created_at: "2026-11-17T03:04:05Z" } };
    const op = defineOperation({ ...FIXTURE_CREATE, name: "fixture_notes.create", examples: { empty }, owner: "#2" });
    expect(buildDummy(op)?.empty).toEqual(empty);
  });

  it("読む操作の失敗は書く操作の理由を含めない", () => {
    const reasons = buildDummy(FIXTURE_LIST)?.failures.map((f) => f.reason);
    expect(reasons).toEqual(["item_invalid", "not_found", "role_insufficient"]);
  });

  it("形の未定は null", () => {
    expect(buildDummy(OPERATIONS.find((op) => isPending(op.item) || isPending(op.result))!)).toBeNull();
  });

  it("要素だけが未定でも null（buildPending と同じく形の未定に数える）", () => {
    const itemOnly = defineOperation({ ...FIXTURE_LIST, item: pendingShape("#9"), owner: "#9" });
    expect(buildPending([itemOnly])).toEqual([{ operation: FIXTURE_LIST.name, owner: "#9" }]);
    expect(buildDummy(itemOnly)).toBeNull();
  });
});

describe("buildReasons・buildRoutes・buildPending", () => {
  it("書く操作は version_mismatch を含み、操作ごとのコードが後ろに続く。冪等の鍵の無い操作は in_progress を含まない", () => {
    const doc = buildReasons(ALL);
    const create = doc.operations["fixture_notes.create"]?.map((r) => r.code) ?? [];
    expect(create).toContain("version_mismatch");
    expect(create.at(-1)).toBe("fixture_limit");
    expect(doc.operations["projects.update"]?.map((r) => r.code)).not.toContain("in_progress");
    expect(doc.request.map((r) => r.code)).toContain("body_not_array");
  });

  it("経路は操作の表の順の POST", () => {
    const routes = buildRoutes(OPERATIONS);
    expect(routes).toHaveLength(OPERATIONS.length);
    expect(routes[0]).toEqual({ method: "POST", path: OPERATIONS[0].route, operation: OPERATIONS[0].name, endpoint: "user" });
  });

  it("形の未定の操作と受け持つ子", () => {
    const pending = buildPending(ALL);
    expect(pending).toHaveLength(OPERATIONS.filter((op) => isPending(op.item) || isPending(op.result)).length);
    expect(pending.find((p) => p.operation === "waiting_counts.get")).toBeUndefined();
    expect(pending.find((p) => p.operation === "issue_requests.create")).toEqual({ operation: "issue_requests.create", owner: "#10" });
    const half = defineOperation({ ...FIXTURE_LIST, name: "fixture_notes.find", order: null, result: pendingShape("#9"), owner: "#9" });
    expect(buildPending([half])).toEqual([{ operation: "fixture_notes.find", owner: "#9" }]);
  });
});

describe("__proto__ という名前の項目", () => {
  // 計算した鍵で書くと、__proto__ は原型でなく自身の項目になる
  const shape = z.strictObject({ ["__proto__"]: z.string(), name: z.string() });
  const op = defineOperation({
    ...FIXTURE_CREATE,
    name: "fixture_protos.create",
    item: shape,
    result: okItem(shape),
    examples: null,
    owner: "#2",
  });
  const doc = buildOperationSchemas([op]);

  // Ajv は properties の __proto__ を自身の項目として扱わず、正しい Schema でもこの項目を余分と見るため、Zod の出力と照らす
  it("operations.schema.json の properties に Zod の出力と同じく残る（required だけに名前が残らない）", () => {
    const item = doc.$defs["fixture_protos.create.item"] as { properties: Record<string, unknown>; required: string[] };
    expect(Object.hasOwn(item.properties, "__proto__")).toBe(true);
    expect(item.required).toContain("__proto__");
    const zod = z.toJSONSchema(shape, { io: "input" }) as { properties: Record<string, unknown> };
    expect(JSON.stringify(item.properties)).toBe(JSON.stringify(zod.properties));
  });
});

describe("buildMcpTools の入力のアイテム", () => {
  const ops: readonly OperationDef[] = [...OPERATIONS, ...FIXTURE_OPERATIONS, ...SCREEN_FIXTURE_OPERATIONS];
  const schemas = buildOperationSchemas(ops);
  const tools = buildMcpTools(ops, schemas);

  it("形を書いた操作の items の要素は HTTP のアイテムの JSON Schema と同じで、必須の ID の無い入力を MCP の形も zod も拒む", () => {
    const shaped = ops.filter((op) => !isPending(op.item) && op.endpoint === "user" && op.humanOnly !== "always");
    expect(shaped.length).toBeGreaterThan(0);
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const op of shaped) {
      const tool = tools.find((t) => t.name === op.name);
      const items = (tool?.inputSchema["properties"] as { items: { items: unknown } }).items.items;
      expect(items, op.name).toEqual(rebasedItem(schemas, op.name));
    }
    const tool = tools.find((t) => t.name === "fixture_reviews.answer");
    const validate = ajv.compile(tool?.inputSchema ?? {});
    const good = { answer: "approved", review_id: `apr_${UUID_V7}`, version: 1, idempotency_key: UUID_V7 };
    const { review_id: _drop, ...noId } = good;
    expect(validate({ items: [good] })).toBe(true);
    expect(validate({ items: [noId] })).toBe(false);
    expect(FIXTURE_REVIEW_ANSWER.item.safeParse(noId).success).toBe(false);
  });

  it("形の未定の操作の items の要素は not の形", () => {
    const pending = ops.find((op) => isPending(op.item) && op.endpoint === "user" && op.humanOnly !== "always");
    const tool = tools.find((t) => t.name === pending?.name);
    expect(tool?.inputSchema).toMatchObject({ properties: { items: { items: { not: {} } } } });
  });
});

// 生成物の $defs の場所を根にした参照を、道具の入力の items の要素の場所へ付け替えた形（自分へ戻る形が無ければ同じ値）
function rebasedItem(schemas: ReturnType<typeof buildOperationSchemas>, name: string): unknown {
  const text = JSON.stringify(schemas.$defs[`${name}.item`]);
  return JSON.parse(text.replaceAll(`"#/$defs/${name}.item`, '"#/properties/items/items'));
}

describe("checkExamples の役割別・プロジェクト別・書いた後の見本", () => {
  it("フロントのテスト用の操作は問題 0", () => {
    expect(checkExamples(SCREEN_FIXTURE_OPERATIONS)).toEqual([]);
  });

  it("形に合わない書いた後の見本と、作り物でないメールの書いた後の見本を問題にする", () => {
    const bad = defineOperation({
      ...FIXTURE_REVIEW_GET,
      examples: {
        ...FIXTURE_REVIEW_GET.examples,
        after: {
          ...FIXTURE_REVIEW_GET.examples?.after,
          "fixture_reviews.answer.approved": [{ ok: true, item: { review_id: "x", state: "approved" } }],
          "fixture_reviews.answer.rejected": [{ ok: true, item: { review_id: `apr_${UUID_V7}`, state: "rejected", note: "ops@corp.test" } }],
        },
      },
    });
    const problems = checkExamples([bad]);
    expect(problems).toEqual(
      expect.arrayContaining([
        // 場面の名前は見本の並びでの位置（approved が 0 番目、rejected が 2 番目）
        expect.objectContaining({ scene: "after.0", index: 0, problem: expect.stringContaining("結果の形に合わない") }),
        expect.objectContaining({ scene: "after.2", index: 0, problem: expect.stringContaining("example.com") }),
      ]),
    );
  });

  it("一覧の書いた後の行と変えた後の行は、一覧の要素の形で照らす", () => {
    const after = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    const bad = defineOperation({
      ...FIXTURE_COMMENT_LIST,
      examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...after, "fixture_comments.create": [{ comment_id: "x" }] } },
    });
    expect(checkExamples([bad])).toEqual([expect.objectContaining({ scene: "after.0", index: 0 })]);
  });

  it("役割の見本の形を照らし、プロジェクト別の見本の行の project_id が鍵と違えば問題にする", () => {
    const role = defineOperation({ ...FIXTURE_TEAM_LIST, examples: { byRole: { owner: [{ ok: true }], member: [] } } });
    expect(checkExamples([role])).toEqual([expect.objectContaining({ scene: "byRole.owner", index: 0 })]);
    const other = FIXTURE_BOARD_LIST.examples?.byProject?.[PROJECT_A] ?? [];
    const project = defineOperation({ ...FIXTURE_BOARD_LIST, examples: { byProject: { [`prj_${UUID_V7}`]: other } } });
    expect(checkExamples([project])).toEqual([
      expect.objectContaining({ scene: "byProject.0", index: 0, problem: expect.stringContaining("project_id") }),
    ]);
  });

  it("見本の鍵だけに置いた作り物でない値も問題にし、診断に鍵の値を載せない", () => {
    const key = "ops@corp.test";
    const project = defineOperation({ ...FIXTURE_BOARD_LIST, examples: { byProject: { [key]: [] } } });
    const projectProblems = checkExamples([project]);
    expect(projectProblems).toEqual([expect.objectContaining({ scene: "byProject", index: 0, problem: expect.stringContaining("example.com") })]);
    const after = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    const modify = after["fixture_comments.withdraw"] as Record<string, unknown>;
    const first = Object.values(modify)[0];
    const list = defineOperation({ ...FIXTURE_COMMENT_LIST, examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...after, "fixture_comments.withdraw": { ...modify, [key]: first } as never } } });
    const afterProblems = checkExamples([list]);
    expect(afterProblems).toEqual([expect.objectContaining({ scene: "after.1.keys", problem: expect.stringContaining("example.com") })]);
    for (const p of [...projectProblems, ...afterProblems]) expect(JSON.stringify(p)).not.toContain(key);
  });

  it("ID 別の見本に形の違う値を置いても投げず、値を含まない診断を返す", () => {
    const pasted = "ghs_abcdefABCDEF0123";
    const after = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    const modify = after["fixture_comments.withdraw"] as Record<string, unknown>;
    const [firstKey] = Object.keys(modify);
    const list = defineOperation({
      ...FIXTURE_COMMENT_LIST,
      examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...after, "fixture_comments.withdraw": { ...modify, [firstKey ?? ""]: pasted } as never, "fixture_comments.other": pasted as never } },
    });
    const others = SCREEN_FIXTURE_OPERATIONS.filter((o) => o.name.startsWith("fixture_comments.") && o.name !== "fixture_comments.list");
    let problems: unknown[] = [];
    expect(() => {
      problems = [...checkExamples([list]), ...checkAfter([list, ...others])];
    }).not.toThrow();
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scene: "after.1", problem: expect.stringContaining("{ row, appended? } の形でない") }),
        expect.objectContaining({ scene: "after.2", problem: expect.stringContaining("並びでも ID 別の表でもない") }),
      ]),
    );
    expect(JSON.stringify(problems)).not.toContain(pasted);
  });

  it("ID 別の見本の値が row・appended のほかの項目を持てば値を伏せて問題にし、ダミーには row と appended だけを書き出す", () => {
    const pasted = "ops@corp.test";
    const after = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    const modify = after["fixture_comments.withdraw"] as Record<string, Record<string, unknown>>;
    const [firstKey = ""] = Object.keys(modify);
    const extra = { ...modify, [firstKey]: { ...modify[firstKey], note: pasted } };
    const list = defineOperation({ ...FIXTURE_COMMENT_LIST, examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...after, "fixture_comments.withdraw": extra as never } } });
    const problems = checkExamples([list]);
    expect(problems).toEqual([expect.objectContaining({ scene: "after.1", index: 0, problem: expect.stringContaining("row・appended のほかの項目") })]);
    expect(JSON.stringify(problems)).not.toContain(pasted);
    expect(JSON.stringify(buildDummy(list))).not.toContain(pasted);
    expect(buildDummy(list)?.after["fixture_comments.withdraw"]).toEqual(modify);
  });
});

describe("checkAfter", () => {
  // 要る見本の集合は、入力欄の判別つきの union の枝から導く（答えの数や値を手で書かない）
  const answers = REVIEW_FIELDS.options.map((o) => [...(o.shape.answer.values as Set<string>)][0] ?? "");
  const withAfter = (after: Record<string, unknown>) =>
    defineOperation({ ...FIXTURE_REVIEW_GET, examples: { ...FIXTURE_REVIEW_GET.examples, after: after as never } });

  it("フロントのテスト用の操作は、判別の枝のすべての答えに見本がそろい問題 0", () => {
    expect(answers.length).toBeGreaterThan(1);
    expect(checkAfter(SCREEN_FIXTURE_OPERATIONS)).toEqual([]);
  });

  it("答えの見本を 1 つずつ消すと、それぞれ問題になる", () => {
    const full = FIXTURE_REVIEW_GET.examples?.after ?? {};
    answers.forEach((answer, i) => {
      const key = `fixture_reviews.answer.${answer}`;
      const { [key]: _drop, ...rest } = full;
      const problems = checkAfter([withAfter(rest), FIXTURE_REVIEW_ANSWER]);
      // 診断には判別値を載せず、判別値の位置を載せる
      expect(problems, answer).toEqual([expect.objectContaining({ operation: "fixture_reviews.answer", problem: expect.stringContaining(`判別値の ${i + 1} 個目`) })]);
      expect(JSON.stringify(problems), answer).not.toContain(key);
    });
  });

  it("判別値を持たない書き込みは、書き込みの名前の見本を求める", () => {
    const { ["fixture_comments.create"]: _drop, ...rest } = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    const list = defineOperation({ ...FIXTURE_COMMENT_LIST, examples: { ...FIXTURE_COMMENT_LIST.examples, after: rest } });
    expect(checkAfter([list, FIXTURE_COMMENT_CREATE])).toEqual([expect.objectContaining({ problem: expect.stringContaining("fixture_comments.create") })]);
  });

  it("表に無い読み出しを指すと問題になり、診断には読み出しの名前を載せず反映先の位置だけを載せる", () => {
    const problems = checkAfter([FIXTURE_REVIEW_ANSWER]);
    expect(problems).toEqual([expect.objectContaining({ operation: "fixture_reviews.answer", scene: "after", index: 0, problem: expect.stringContaining("操作の表に無い") })]);
    expect(JSON.stringify(problems)).not.toContain("fixture_reviews.get");
  });

  it("k 件目の書き込みの成功の結果と、読み出しの側の k 件目の行の ID が食い違うと問題になる", () => {
    const after = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    const created = (after["fixture_comments.create"] as Array<Record<string, unknown>>).slice();
    created.reverse();
    const list = defineOperation({ ...FIXTURE_COMMENT_LIST, examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...after, "fixture_comments.create": created } } });
    const problems = checkAfter([list, FIXTURE_COMMENT_CREATE, ...SCREEN_FIXTURE_OPERATIONS.filter((o) => o.name === "fixture_comments.withdraw")]);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((p) => p.problem.includes("件目"))).toBe(true);
  });

  it("1 件の読み出しへ結果の ID で反映する行を作る書き込みは、AFTER_ROWS 件の見本と ID を照らす", () => {
    const ids = Array.from({ length: CREATED_COMMENT_IDS.length }, (_, i) => `apr_01935b4e-7c2a-7d10-8f3e-${(80 + i).toString(16).padStart(12, "0")}`);
    const results = ids.map((id) => ({ ok: true, item: { review_id: id, state: "waiting" } }));
    const create = defineOperation({
      name: "fixture_reviews.create",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ title: z.string() }),
      sameTarget: "item",
      result: okItem(z.strictObject({ review_id: idOf("apr"), state: z.enum(["waiting"]) })),
      after: [{ read: "fixture_reviews.get", target: "result.item.review_id" }],
      examples: { normal: results, edge: [] },
      owner: "#28",
    });
    const getWith = (samples: unknown[]) => withAfter({ ...FIXTURE_REVIEW_GET.examples?.after, "fixture_reviews.create": samples });
    expect(checkAfter([getWith(results), create])).toEqual([]);
    for (const samples of [[], results.slice(0, 2), results.slice().reverse()]) {
      const problems = checkAfter([getWith(samples), create]);
      expect(problems.length, String(samples.length)).toBeGreaterThan(0);
      expect(problems.every((p) => p.operation === "fixture_reviews.create" && p.problem.includes("件目"))).toBe(true);
    }
  });

  it("1 件の読み出しへ結果の ID で反映する書き込みは、先頭の親 ID でなく反映先に指定した結果の項目を照らす", () => {
    const projectId = `prj_01935b4e-7c2a-7d10-8f3e-${(70).toString(16).padStart(12, "0")}`;
    const ids = Array.from({ length: CREATED_COMMENT_IDS.length }, (_, i) => `apr_01935b4e-7c2a-7d10-8f3e-${(90 + i).toString(16).padStart(12, "0")}`);
    // 先頭に親の project_id を置き、どの件目も同じ値にする
    const resultOf = (id: string) => ({ ok: true, item: { project_id: projectId, review_id: id } });
    const shape = okItem(z.strictObject({ project_id: idOf("prj"), review_id: idOf("apr") }));
    const get = defineOperation({
      name: "fixture_reviews.get",
      features: ["F1"],
      access: "read",
      delegationKind: "read",
      item: z.strictObject({ review_id: idOf("apr") }),
      result: shape,
      examples: { normal: [resultOf(ids[0] ?? "")], edge: [], after: { "fixture_reviews.create": ids.map(resultOf) } },
      owner: "#28",
    });
    const createWith = (results: unknown[]) =>
      defineOperation({
        name: "fixture_reviews.create",
        features: ["F1"],
        access: "write",
        delegationKind: "run",
        item: z.strictObject({ project_id: idOf("prj") }),
        sameTarget: "item",
        result: shape,
        after: [{ read: "fixture_reviews.get", target: "result.item.review_id" }],
        examples: { normal: results, edge: [] },
        owner: "#28",
      });
    expect(checkAfter([get, createWith(ids.map(resultOf))])).toEqual([]);
    const problems = checkAfter([get, createWith(ids.slice().reverse().map(resultOf))]);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((p) => p.problem.includes("ID が違う"))).toBe(true);
  });

  it("1 件の読み出しの、既にある対象を変える書き込みの見本が空だと問題になる", () => {
    const after = { ...FIXTURE_REVIEW_GET.examples?.after, "fixture_reviews.answer.approved": [] };
    expect(checkAfter([withAfter(after), FIXTURE_REVIEW_ANSWER])).toEqual([expect.objectContaining({ problem: expect.stringContaining("空") })]);
  });

  it("対象の ID をアイテムから取る 1 件の読み出しの並びの見本は、どれも反映先の項目に異なる対象の ID を持つ", () => {
    const other = `apr_01935b4e-7c2a-7d10-8f3e-${(120).toString(16).padStart(12, "0")}`;
    const openedOf = (id: string) => ({ ok: true, item: { review_id: id, state: "waiting" } });
    const open = defineOperation({
      name: "fixture_reviews.open",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ review_id: idOf("apr"), title: z.string() }),
      sameTarget: "item",
      result: okItem(z.strictObject({ review_id: idOf("apr"), state: z.enum(["waiting"]) })),
      after: [{ read: "fixture_reviews.get", target: "item.review_id" }],
      owner: "#28",
    });
    const getWith = (samples: unknown[]) => withAfter({ ...FIXTURE_REVIEW_GET.examples?.after, "fixture_reviews.open": samples });
    expect(checkAfter([getWith([openedOf(REVIEW_ID), openedOf(other)]), open])).toEqual([]);
    for (const [samples, needle] of [
      [[openedOf(REVIEW_ID), openedOf(REVIEW_ID)], "重なる"],
      [[openedOf(REVIEW_ID), { ok: true, item: { state: "waiting" } }], "対象の ID を持たない"],
    ] as const) {
      expect(checkAfter([getWith([...samples]), open]), needle).toEqual([
        expect.objectContaining({ operation: "fixture_reviews.open", problem: expect.stringContaining(needle) }),
      ]);
    }
  });

  it("行の ID を鍵にした 1 件の読み出しの見本は、鍵と見本の反映先の項目の対象の ID が同じ", () => {
    const other = `apr_01935b4e-7c2a-7d10-8f3e-${(121).toString(16).padStart(12, "0")}`;
    const resultOf = (id: string) => ({ ok: true, item: { review_id: id, state: "waiting" } });
    const open = defineOperation({
      name: "fixture_reviews.open",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ project_id: idOf("prj") }),
      sameTarget: "item",
      result: okItem(z.strictObject({ review_id: idOf("apr"), state: z.enum(["waiting"]) })),
      after: [{ read: "fixture_reviews.get", target: "result.item.review_id" }],
      examples: { normal: [resultOf(REVIEW_ID)], edge: [] },
      owner: "#28",
    });
    const getWith = (row: unknown) => withAfter({ ...FIXTURE_REVIEW_GET.examples?.after, "fixture_reviews.open": { [REVIEW_ID]: { row } } });
    expect(checkAfter([getWith(resultOf(REVIEW_ID)), open])).toEqual([]);
    expect(checkAfter([getWith(resultOf(other)), open])).toEqual([
      expect.objectContaining({ operation: "fixture_reviews.open", problem: expect.stringContaining("鍵が、見本の行の、読み出しの対象自身の ID の項目の値と違う") }),
    ]);
  });

  it("行の ID を鍵にした 1 件の読み出しの見本は、書き込みの反映先と違う名前の、読み出しの結果の ID の項目で照らす", () => {
    const other = `apr_01935b4e-7c2a-7d10-8f3e-${(122).toString(16).padStart(12, "0")}`;
    const resultOf = (id: string) => ({ ok: true, item: { review_id: id, state: "waiting" } });
    const reopen = defineOperation({
      name: "fixture_reviews.reopen",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ target_review_id: idOf("apr") }),
      sameTarget: "item",
      result: okItem(z.strictObject({ target_review_id: idOf("apr") })),
      after: [{ read: "fixture_reviews.get", target: "item.target_review_id" }],
      examples: { normal: [{ ok: true, item: { target_review_id: REVIEW_ID } }], edge: [] },
      owner: "#28",
    });
    const getWith = (row: unknown) => withAfter({ ...FIXTURE_REVIEW_GET.examples?.after, "fixture_reviews.reopen": { [REVIEW_ID]: { row } } });
    expect(checkAfter([getWith(resultOf(REVIEW_ID)), reopen])).toEqual([]);
    expect(checkAfter([getWith(resultOf(other)), reopen])).toEqual([
      expect.objectContaining({ operation: "fixture_reviews.reopen", problem: expect.stringContaining("鍵が、見本の行の、読み出しの対象自身の ID の項目の値と違う") }),
    ]);
  });

  it("行の ID を鍵にした 1 件の読み出しの見本は、参照先の ID の項目だけが鍵と同じなら通さない", () => {
    const other = `apr_01935b4e-7c2a-7d10-8f3e-${(123).toString(16).padStart(12, "0")}`;
    // 読み出しの結果は、対象自身の review_id と、参照先の previous_review_id を持つ
    const get = defineOperation({
      ...FIXTURE_REVIEW_GET,
      result: okItem(z.strictObject({ review_id: idOf("apr"), previous_review_id: idOf("apr").nullable(), state: z.enum(["waiting", "approved", "request_changes", "rejected"]) })),
      examples: {
        normal: [{ ok: true, item: { review_id: REVIEW_ID, previous_review_id: null, state: "waiting" } }],
        edge: [],
        after: {
          ...Object.fromEntries(answers.map((a) => [`fixture_reviews.answer.${a}`, [{ ok: true, item: { review_id: REVIEW_ID, previous_review_id: null, state: a } }]])),
        },
      },
    });
    const reopen = defineOperation({
      name: "fixture_reviews.reopen",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ target_review_id: idOf("apr") }),
      sameTarget: "item",
      result: okItem(z.strictObject({ target_review_id: idOf("apr") })),
      after: [{ read: "fixture_reviews.get", target: "item.target_review_id" }],
      examples: { normal: [{ ok: true, item: { target_review_id: REVIEW_ID } }], edge: [] },
      owner: "#28",
    });
    const getWith = (item: unknown) =>
      defineOperation({ ...get, examples: { ...get.examples, after: { ...get.examples?.after, "fixture_reviews.reopen": { [REVIEW_ID]: { row: { ok: true, item } } } } } });
    // 正常: 書き込みの target_review_id と読み出しの review_id で名前が違っても、対象自身の ID が鍵と同じなら通す
    expect(checkAfter([getWith({ review_id: REVIEW_ID, previous_review_id: other, state: "waiting" }), reopen, FIXTURE_REVIEW_ANSWER])).toEqual([]);
    // 異常: 対象自身の ID は別のレビューで、参照先の previous_review_id だけが鍵と同じ
    expect(checkAfter([getWith({ review_id: other, previous_review_id: REVIEW_ID, state: "waiting" }), reopen, FIXTURE_REVIEW_ANSWER])).toEqual([
      expect.objectContaining({ operation: "fixture_reviews.reopen", problem: expect.stringContaining("鍵が、見本の行の、読み出しの対象自身の ID の項目の値と違う") }),
    ]);
  });

  it("所属先の ID が入出力に共存する 1 件の読み出しは、targetId で示した対象自身の ID の項目で照らす", () => {
    const other = `apr_01935b4e-7c2a-7d10-8f3e-${(124).toString(16).padStart(12, "0")}`;
    // 読み出しの入力と結果は、対象自身の review_id と、所属先の project_id の両方を持つ
    const getOf = (targetId: string | null) =>
      defineOperation({
        ...FIXTURE_REVIEW_GET,
        item: z.strictObject({ project_id: idOf("prj"), review_id: idOf("apr") }),
        result: okItem(z.strictObject({ project_id: idOf("prj"), review_id: idOf("apr"), state: z.enum(["waiting", "approved", "request_changes", "rejected"]) })),
        targetId,
        examples: {
          normal: [{ ok: true, item: { project_id: PROJECT_A, review_id: REVIEW_ID, state: "waiting" } }],
          edge: [],
          after: Object.fromEntries(answers.map((a) => [`fixture_reviews.answer.${a}`, [{ ok: true, item: { project_id: PROJECT_A, review_id: REVIEW_ID, state: a } }]])),
        },
      });
    const reopen = defineOperation({
      name: "fixture_reviews.reopen",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ project_id: idOf("prj"), target_review_id: idOf("apr") }),
      sameTarget: "item",
      result: okItem(z.strictObject({ target_review_id: idOf("apr") })),
      after: [{ read: "fixture_reviews.get", target: "item.target_review_id" }],
      examples: { normal: [{ ok: true, item: { target_review_id: REVIEW_ID } }], edge: [] },
      owner: "#28",
    });
    const getWith = (targetId: string | null, item: unknown) => {
      const get = getOf(targetId);
      return defineOperation({ ...get, examples: { ...get.examples, after: { ...get.examples?.after, "fixture_reviews.reopen": { [REVIEW_ID]: { row: { ok: true, item } } } } } });
    };
    const right = { project_id: PROJECT_A, review_id: REVIEW_ID, state: "waiting" };
    const wrong = { project_id: PROJECT_A, review_id: other, state: "waiting" };
    // 正常: targetId で review_id を示せば、鍵が対象自身の ID と同じ見本を通す
    expect(checkAfter([getWith("review_id", right), reopen, FIXTURE_REVIEW_ANSWER])).toEqual([]);
    // 異常: 対象自身の ID が鍵と違えば、所属先の ID が同じでも通さない
    expect(checkAfter([getWith("review_id", wrong), reopen, FIXTURE_REVIEW_ANSWER])).toEqual([
      expect.objectContaining({ operation: "fixture_reviews.reopen", problem: expect.stringContaining("鍵が、見本の行の、読み出しの対象自身の ID の項目の値と違う") }),
    ]);
    // targetId を書かなければ、review_id と project_id のどちらか決まらないので、targetId を書かせる
    expect(checkAfter([getWith(null, right), reopen, FIXTURE_REVIEW_ANSWER])).toEqual([
      expect.objectContaining({ operation: "fixture_reviews.reopen", problem: expect.stringContaining("targetId") }),
    ]);
  });

  it("z.enum で複数の答えをまとめた枝も、答えごとの見本を求める", () => {
    const fields = z.discriminatedUnion("answer", [
      z.strictObject({ answer: z.literal("approved") }),
      z.strictObject({ answer: z.enum(["request_changes", "rejected"]), reason: z.string().min(1).max(2000) }),
    ]);
    const answer = defineOperation({ ...FIXTURE_REVIEW_ANSWER, fields, item: itemWith(fields, { review_id: idOf("apr"), version: z.int().min(1), idempotency_key: z.uuid() }) });
    const full = FIXTURE_REVIEW_GET.examples?.after ?? {};
    expect(checkAfter([FIXTURE_REVIEW_GET, answer])).toEqual([]);
    const { ["fixture_reviews.answer.rejected"]: _drop, ...rest } = full;
    expect(checkAfter([withAfter(rest), answer])).toEqual([expect.objectContaining({ problem: expect.stringContaining("判別値の 3 個目") })]);
  });

  it("行を作る書き込みの成功の結果は AFTER_ROWS 件ある", () => {
    expect(FIXTURE_COMMENT_CREATE.examples?.normal).toHaveLength(CREATED_COMMENT_IDS.length);
  });

  it("既にある行を変える書き込みの見本の鍵が現れうる行とそろわない・足す行が鍵の行を指さないと問題になる", () => {
    const after = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    const modify = after["fixture_comments.withdraw"] as Record<string, { row: Record<string, unknown>; appended?: Record<string, unknown> }>;
    const { [NORMAL_COMMENT_IDS[0]]: _drop, ...missing } = modify;
    const second = NORMAL_COMMENT_IDS[1];
    const wrongAppend = { ...modify, [second]: { row: modify[second]?.row, appended: { ...modify[second]?.appended, withdraws: null } } };
    const others = SCREEN_FIXTURE_OPERATIONS.filter((o) => o.name.startsWith("fixture_comments.") && o.name !== "fixture_comments.list");
    for (const [label, table, needle] of [
      ["鍵の欠け", missing, "鍵"],
      ["足す行", wrongAppend, "足す行"],
    ] as const) {
      const list = defineOperation({ ...FIXTURE_COMMENT_LIST, examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...after, "fixture_comments.withdraw": table } } });
      expect(checkAfter([list, ...others]), label).toEqual([expect.objectContaining({ operation: "fixture_comments.withdraw", problem: expect.stringContaining(needle) })]);
    }
  });

  const commentOthers = () => SCREEN_FIXTURE_OPERATIONS.filter((o) => o.name.startsWith("fixture_comments.") && o.name !== "fixture_comments.list");
  const listWith = (over: Record<string, unknown>) => defineOperation({ ...FIXTURE_COMMENT_LIST, ...over } as never);
  type Change = { row: Record<string, unknown>; appended?: Record<string, unknown> };
  const withdrawTable = () => (FIXTURE_COMMENT_LIST.examples?.after ?? {})["fixture_comments.withdraw"] as Record<string, Change>;

  it("変えた後の行の、行自身の ID が鍵と違うと問題になる", () => {
    const table = withdrawTable();
    const [a, b] = NORMAL_COMMENT_IDS;
    const swapped = { ...table, [a]: { ...table[a], row: table[b]?.row } };
    const list = listWith({ examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...FIXTURE_COMMENT_LIST.examples?.after, "fixture_comments.withdraw": swapped } } });
    expect(checkAfter([list, ...commentOthers()])).toEqual([expect.objectContaining({ problem: expect.stringContaining("行自身の ID が鍵と違う") })]);
  });

  it("足す行は、参照先の項目（appendedRef）の値だけを鍵と照らす", () => {
    const table = withdrawTable();
    const [a, b] = NORMAL_COMMENT_IDS;
    // 本文に鍵の ID を書いても、参照先の項目が別の行を指せば通さない
    const elsewhere = { ...table, [a]: { ...table[a], appended: { ...table[a]?.appended, body: a, withdraws: b } } };
    const list = listWith({ examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...FIXTURE_COMMENT_LIST.examples?.after, "fixture_comments.withdraw": elsewhere } } });
    expect(checkAfter([list, ...commentOthers()])).toEqual([expect.objectContaining({ problem: expect.stringContaining("参照先の項目の値が鍵と違う") })]);
    // 反映先に appendedRef が無ければ、足す行を照らせないので問題にする
    const withdraw = commentOthers().find((o) => o.name === "fixture_comments.withdraw");
    const noRef = defineOperation({ ...withdraw, after: [{ read: "fixture_comments.list", target: "item.thread_id" }] } as never);
    const rest = commentOthers().filter((o) => o.name !== "fixture_comments.withdraw");
    expect(checkAfter([FIXTURE_COMMENT_LIST, noRef, ...rest])[0]).toEqual(expect.objectContaining({ problem: expect.stringContaining("appendedRef") }));
  });

  it("足す行は固有の行自身の ID を持ち、一覧に現れうる行ともほかの足す行とも重ならない", () => {
    const table = withdrawTable();
    const [a, b] = NORMAL_COMMENT_IDS;
    const withTable = (t: Record<string, Change>) =>
      listWith({ examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...FIXTURE_COMMENT_LIST.examples?.after, "fixture_comments.withdraw": t } } });
    // 足す行の ID を元の行と同じにする
    const sameAsKey = { ...table, [a]: { ...table[a], appended: { ...table[a]?.appended, comment_id: a } } } as Record<string, Change>;
    expect(checkAfter([withTable(sameAsKey), ...commentOthers()])).toEqual([expect.objectContaining({ problem: expect.stringContaining("一覧に現れうる行の ID と重なる") })]);
    // 2 つの足す行の ID を同じにする
    const twice = { ...table, [b]: { ...table[b], appended: { ...table[b]?.appended, comment_id: table[a]?.appended?.["comment_id"] } } } as Record<string, Change>;
    expect(checkAfter([withTable(twice), ...commentOthers()])).toEqual([expect.objectContaining({ problem: expect.stringContaining("前の足す行の ID と重なる") })]);
  });

  it("作る行の見本が AFTER_ROWS 件を超えると、変えた後の見本の鍵を求めずに作る行の見本の位置で問題にする", () => {
    const after = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    const created = after["fixture_comments.create"] as Record<string, unknown>[];
    const sixth = { ...created[0], comment_id: `ntc_01935b4e-7c2a-7d10-8f3e-${"7".repeat(12)}` };
    const list = listWith({ examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...after, "fixture_comments.create": [...created, sixth] } } });
    expect(checkAfter([list, ...commentOthers()])).toEqual([
      expect.objectContaining({ operation: "fixture_comments.create", problem: expect.stringContaining(`${AFTER_ROWS} 件を超える`) }),
    ]);
  });

  it("一覧の行自身の ID の項目が、行のどの枝でも必ずある文字列でなければ問題にする", () => {
    const numbered = z.strictObject({ comment_id: idOf("ntc"), thread_id: idOf("spr"), body: z.string(), withdrawn_at: z.string().nullable(), withdraws: idOf("ntc").nullable(), version: z.int() });
    // rowId を書かずに、名前が _id で終わる項目が 1 つも文字列でない行の形
    const list = listWith({ rowId: null, result: okList(z.strictObject({ entry_id: z.int(), body: z.string() })), examples: { normal: [], edge: [] } });
    expect(checkAfter([list, ...commentOthers()])).toEqual(
      expect.arrayContaining([expect.objectContaining({ problem: expect.stringContaining("必ずある文字列でない") })]),
    );
    expect(() => listWith({ result: okList(numbered), rowId: "version" })).toThrow(/必ずある文字列でない/);
  });

  it("プロジェクト別の見本を持つ一覧へ作る行と変えた後の行は、所属のプロジェクトを照らす", () => {
    const boardOf = (n: number, project: string) => ({ board_id: `spr_01935b4e-7c2a-7d10-8f3e-${String(n).padStart(12, "0")}`, project_id: project, title: `board ${n}` });
    // 作る行の見本は A・B・A・B・A の順に並ぶ
    const projectAt = (k: number) => (k % 2 === 0 ? PROJECT_A : PROJECT_B);
    const fields = z.strictObject({ title: z.string().min(1).max(200) });
    const createWith = (resultProject: (k: number) => string) =>
      defineOperation({
        name: "fixture_boards.create",
        features: ["F1"],
        access: "write",
        delegationKind: "run",
        fields,
        item: itemWith(fields, { project_id: idOf("prj") }),
        sameTarget: "item",
        result: okItem(z.strictObject({ board_id: idOf("spr"), project_id: idOf("prj") })),
        after: [{ read: "fixture_boards.list", target: "item.project_id" }],
        examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => ({ ok: true, item: { board_id: boardOf(100 + k, projectAt(k)).board_id, project_id: resultProject(k) } })), edge: [] },
        owner: "#28",
      });
    const create = createWith(projectAt);
    const rows = (project: (k: number) => string) => Array.from({ length: AFTER_ROWS }, (_, k) => boardOf(100 + k, project(k)));
    const listOf = (created: unknown[]) => defineOperation({ ...FIXTURE_BOARD_LIST, examples: { ...FIXTURE_BOARD_LIST.examples, after: { "fixture_boards.create": created } } });
    expect(checkAfter([listOf(rows(projectAt)), create])).toEqual([]);
    const unknown = rows(projectAt).map((r, k) => (k === 0 ? { ...r, project_id: `prj_${UUID_V7}` } : r));
    expect(checkAfter([listOf(unknown), create])).toEqual([expect.objectContaining({ problem: expect.stringContaining("鍵のどれでもない") })]);
    // 成功の結果の project_id が、組になる見本の行の project_id と違う
    expect(checkAfter([listOf(rows(projectAt)), createWith(() => PROJECT_A)])).toEqual(
      [1, 3].map((k) => expect.objectContaining({ problem: expect.stringContaining(`${k + 1} 件目の書き込みの成功の結果の project_id`) })),
    );
    // B の行の見本が 1 つも無いと、B への作成がいつも 503 になるため問題にする。診断にはプロジェクトの ID を載せず、鍵の位置を載せる
    const onlyA = checkAfter([listOf(rows(() => PROJECT_A)), createWith(() => PROJECT_A)]);
    expect(onlyA).toEqual([expect.objectContaining({ problem: expect.stringContaining("2 個目の鍵のプロジェクトに、作る行の見本が") })]);
    expect(JSON.stringify(onlyA)).not.toContain(PROJECT_B);
  });

  it("プロジェクト別と役割別の見本にだけ現れる行も、変えた後の見本の鍵に求める", () => {
    const normal = FIXTURE_COMMENT_LIST.examples?.normal ?? [];
    const table = withdrawTable();
    const extraId = `ntc_01935b4e-7c2a-7d10-8f3e-${"9".repeat(12)}`;
    const base = (normal[0] ?? {}) as { items: Record<string, unknown>[] };
    const onlyHere = { ...base, items: [{ ...base.items[0], comment_id: extraId }] };
    const byRole = { owner: [...normal, onlyHere], member: normal };
    // 鍵が無ければ欠けとして問題にする
    const lacking = listWith({ examples: { ...FIXTURE_COMMENT_LIST.examples, byRole } });
    expect(checkAfter([lacking, ...commentOthers()])).toEqual([expect.objectContaining({ problem: expect.stringContaining("鍵が無い") })]);
    // 鍵を用意すれば、余分な鍵として拒まない
    const row = { ...table[NORMAL_COMMENT_IDS[0]]?.row, comment_id: extraId };
    const appended = { ...table[NORMAL_COMMENT_IDS[0]]?.appended, comment_id: `ntc_01935b4e-7c2a-7d10-8f3e-${"8".repeat(12)}`, withdraws: extraId };
    const after = { ...FIXTURE_COMMENT_LIST.examples?.after, "fixture_comments.withdraw": { ...table, [extraId]: { row, appended } } };
    const covered = listWith({ examples: { ...FIXTURE_COMMENT_LIST.examples, byRole, after } });
    expect(checkAfter([covered, ...commentOthers()])).toEqual([]);
  });

  it("一覧の行自身の ID は rowId で決め、項目の並びによらない", () => {
    const after = FIXTURE_COMMENT_LIST.examples?.after ?? {};
    // thread_id を comment_id より前に並べても、別々の投稿を重なりとみなさない
    const reorder = (r: unknown) => {
      const { thread_id, ...rest } = r as Record<string, unknown>;
      return { thread_id, ...rest };
    };
    const created = (after["fixture_comments.create"] as unknown[]).map(reorder);
    const list = listWith({ examples: { ...FIXTURE_COMMENT_LIST.examples, after: { ...after, "fixture_comments.create": created } } });
    expect(checkAfter([list, ...commentOthers()])).toEqual([]);
    // rowId が無く、行の形に _id の項目が 2 つあれば、rowId を書かせる
    const unset = listWith({ rowId: null });
    expect(checkAfter([unset, ...commentOthers()])).toEqual(expect.arrayContaining([expect.objectContaining({ problem: expect.stringContaining("rowId") })]));
  });

  it("一覧の行自身の ID の項目の誤りは、読み出しの名前を頭に付けた全文で、書き込みの反映先ごとに 1 件だけ出す（現状固定）", () => {
    const strings = listWith({ rowId: null, result: okList(z.strictObject({ entry_id: z.int(), body: z.string() })), examples: { normal: [], edge: [] } });
    const unset = listWith({ rowId: null });
    for (const [list, problem] of [
      [strings, "fixture_comments.list の一覧の行自身の ID の項目が、行の形のどの枝でも必ずある文字列でない"],
      [unset, "fixture_comments.list の一覧の行自身の ID の項目が 1 つに決まらない（一覧の操作の定義に rowId で行自身の ID の項目を書く）"],
    ] as const) {
      expect(checkAfter([list, ...commentOthers()]), problem).toEqual([
        { operation: "fixture_comments.create", scene: "after", index: 0, problem },
        { operation: "fixture_comments.withdraw", scene: "after", index: 0, problem },
      ]);
    }
  });

  it("未登録の反映先の読み出しの名前を、診断に載せない", () => {
    const pasted = "acme_internal.secret_endpoint";
    const create = defineOperation({ ...FIXTURE_COMMENT_CREATE, after: [{ read: pasted, target: "item.thread_id" }] } as never);
    const problems = checkAfter([create]);
    expect(problems).toEqual([expect.objectContaining({ operation: "fixture_comments.create", problem: expect.stringContaining("操作の表に無い") })]);
    expect(JSON.stringify(problems)).not.toContain(pasted);
  });
});

describe("buildInputFields", () => {
  const text = buildInputFields(SCREEN_FIXTURE_OPERATIONS);

  it("入力欄を持つ操作ごとに表を作り、差し戻しの理由の上限が出る", () => {
    expect(text).toContain("## `fixture_reviews.answer`");
    expect(text).toContain("## `fixture_comments.create`");
    expect(text).not.toContain("## `fixture_reviews.get`");
    expect(text).toMatch(/\| `answer` = `"request_changes"` \| `reason` \| 文字列 \| 必須 \| 1〜2000 字 \|/);
  });

  it("union の枝ごとに必須を出す", () => {
    expect(text).toMatch(/\| `answer` = `"rejected"` \| `reason` \| 文字列 \| 任意 \| 1〜2000 字 \|/);
    expect(text).toMatch(/\| `answer` = `"approved"` \| `answer` \| 定数 `"approved"` \| 必須 \| — \|/);
  });

  it("端を含まない数の境界を「より大きい」「未満」で出す", () => {
    const fields = z.strictObject({ below: z.number().lt(10), between: z.number().gt(0).lt(10), mixed: z.int().min(1).lt(10), both: z.int().min(1).max(9) });
    const op = defineOperation({ ...FIXTURE_COMMENT_CREATE, name: "fixture_bounds.create", fields, item: itemWith(fields, {}), after: [] });
    const table = buildInputFields([op]);
    expect(table).toMatch(/\| `below` \| 数 \| 必須 \| 10 未満 \|/);
    expect(table).toMatch(/\| `between` \| 数 \| 必須 \| 0 より大きい・10 未満 \|/);
    expect(table).toMatch(/\| `mixed` \| 整数 \| 必須 \| 1 以上・10 未満 \|/);
    expect(table).toMatch(/\| `both` \| 整数 \| 必須 \| 1〜9 \|/);
  });

  it("z.enum の判別値の枝は、その枝の値をすべて出す", () => {
    const fields = z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal("approved") }), z.strictObject({ answer: z.enum(["request_changes", "rejected"]) })]);
    const op = defineOperation({ ...FIXTURE_REVIEW_ANSWER, name: "fixture_enums.answer", fields, item: itemWith(fields, { review_id: idOf("apr"), version: z.int().min(1), idempotency_key: z.uuid() }), after: [] });
    expect(buildInputFields([op])).toContain('| `answer` = `"request_changes"`・`"rejected"` | `answer` | 列挙（`"request_changes"`・`"rejected"`） |');
  });

  it("数の 1 と文字列の \"1\" の判別値を、枝の欄と型の欄で見分けられる形で出す", () => {
    const fields = z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal(1) }), z.strictObject({ answer: z.literal("1"), reason: z.string().min(1).max(2000) })]);
    const op = defineOperation({ ...FIXTURE_REVIEW_ANSWER, name: "fixture_mixed.answer", fields, item: itemWith(fields, { review_id: idOf("apr"), version: z.int().min(1), idempotency_key: z.uuid() }), after: [] });
    const table = buildInputFields([op]);
    expect(table).toContain("| `answer` = `1` | `answer` | 定数 `1` | 必須 | — |");
    expect(table).toContain('| `answer` = `"1"` | `answer` | 定数 `"1"` | 必須 | — |');
    expect(table).toContain('| `answer` = `"1"` | `reason` | 文字列 | 必須 | 1〜2000 字 |');
  });

  it("JSON Schema に変換できない型（z.date）で投げる", () => {
    const fields = z.strictObject({ blob: z.date() });
    const op = defineOperation({ ...FIXTURE_COMMENT_CREATE, name: "fixture_blobs.create", fields, item: z.strictObject({ blob: z.string() }), after: [] });
    expect(() => buildInputFields([op])).toThrow(/表に出せない/);
  });

  it("和の型は選択肢を並べ、同じ文は 1 つにまとめる", () => {
    const [first, second] = [z.strictObject({ a: z.string() }), z.strictObject({ b: z.string() })];
    const fields = z.strictObject({ body: z.union([z.string().max(9), z.union([first, second]), z.null()]) });
    const op = defineOperation({ ...FIXTURE_COMMENT_CREATE, name: "fixture_unions.create", fields, item: z.strictObject({ body: z.string() }), after: [] });
    expect(buildInputFields([op])).toContain("| — | `body` | 文字列 か オブジェクト か null | 必須 | 9 字まで |");
  });

  it("JSON Schema に変換でき表に出せない型の診断に、入力欄の名前を含めず位置を載せる", () => {
    const fields = z.strictObject({ project_id: z.string(), secret_named_field: z.unknown() });
    const op = defineOperation({ ...FIXTURE_COMMENT_CREATE, name: "fixture_blobs.create", fields, item: z.strictObject({ blob: z.string() }), after: [] });
    expect(() => buildInputFields([op])).toThrow("fixture_blobs.create の 1 番目の枝の 2 番目の入力欄: 入力欄の型を表に出せない");
    expect(() => buildInputFields([op])).not.toThrow(/secret_named_field/);
  });
});
