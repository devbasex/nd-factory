import { createHash } from "node:crypto";
import { type Faker, faker } from "@faker-js/faker";
import { z } from "zod";
import { createDocument } from "zod-openapi";
import { fake, seed, setFaker } from "zod-schema-faker/v4";
import { type AfterReadOf, type ResolvedTarget, resolvedTargetsOf, successCandidatesOf } from "../src/after-pool.ts";
import type { DummyDoc } from "../src/client.ts";
import { SECRET_SHAPES } from "../src/data.ts";
import { PREFIX_SHAPE } from "../src/settings.ts";
import { BRANCH_NAME_SHAPE } from "../src/rows/local.ts";
import {
  AFTER_ROWS,
  type AfterChange,
  type AfterPath,
  type AfterTarget,
  afterKindOf,
  afterPathOf,
  afterSampleKey,
  branchHasDiscriminator,
  createdIdsOf,
  type DiscriminatorValue,
  discriminatorValuesOf,
  idFieldsOfShape,
  isPending,
  isStringIdAt,
  itemReasonsOf,
  listRowIdFieldOf,
  listRowShapeOf,
  MAX_ITEMS,
  type OperationDef,
  type OperationExamples,
  PROJECT_FIELD,
  projectOf,
  resultItemFieldOf,
  resultSchemaOf,
  rowIdOf,
  type Shape,
} from "../src/operation.ts";
import { ITEM_REASONS, problemBody, type ReasonDef, REQUEST_REASONS } from "../src/reasons.ts";
import { AWS_ACCOUNT_ID, itemsArray } from "../src/values.ts";
import { GenerateError } from "./generate-error.ts";

// 操作の表から生成物を組む（設計の「生成物」の表）。どの関数も値を返すだけで、書くのは generate.ts

type JsonSchema = Record<string, unknown>;
export type JsonSchemaDoc = { $schema: string; $defs: Record<string, JsonSchema> };
export type OpenApiDoc = ReturnType<typeof createDocument>;
export type McpToolDoc = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  annotations: { readOnlyHint: boolean; idempotentHint: boolean; destructiveHint: boolean };
};
export type RouteDoc = { method: "POST"; path: string; operation: string; endpoint: OperationDef["endpoint"] };
type ReasonPair = { code: string; status: number };
export type ReasonsDoc = { request: ReasonPair[]; item: ReasonPair[]; operations: Record<string, ReasonPair[]> };
export type PendingDoc = { operation: string; owner: string };
// 見本の場面。normal・edge・empty と、byRole.<役割>・byProject.<n>・after.<n>（n は見本の並びでの位置）、書いた後の反映先を照らす after。
// 見本の鍵（プロジェクトの ID・見本の名前・行の ID）は場面の名前に入れない（鍵の値を CI のログに残さない）
type ExampleScene = string;
export type ExampleProblem = { operation: string; scene: ExampleScene; index: number; problem: string };
export type Examples = { normal: unknown[]; edge: unknown[] };
export type ExampleSet = Examples & {
  empty: unknown;
  byRole: { owner: unknown[]; member: unknown[] } | null;
  after: NonNullable<OperationExamples["after"]>;
  byProject: Record<string, unknown[]> | null;
  refusals: Record<string, string> | null;
};

const JSON_SCHEMA_DRAFT = "https://json-schema.org/draft/2020-12/schema";
const DESTRUCTIVE_VERBS = new Set(["delete", "remove", "cancel", "revoke"]);
const NORMAL_COUNT = 3;
// 作り物の値（AGENTS.md）。見本の 12 桁の数とメールの域名はこれだけを許す
const FAKE_ACCOUNT_ID = "123456789012";
const FAKE_MAIL_DOMAIN = "example.com";
const FAKE_MAIL = `ops@${FAKE_MAIL_DOMAIN}`;
const FAKE_PREFIX = "acme";
const FAKE_BRANCH = "feature/login";
// 境目の見本の文字列の元の長さの下限。形に上限がある文字列は、その上限まで伸ばしてから切り詰める
const EDGE_TEXT_LENGTH = 1024;

function shapeSchema(shape: Shape): z.ZodType {
  return isPending(shape) ? shape.schema : shape;
}

function resultShapeSchema(op: OperationDef): z.ZodType {
  return isPending(op.result) ? op.result.schema : resultSchemaOf(op);
}

// 要素は受け取る値の形（入力のモード）、結果は返す値の形（出力のモード）で出す。zod-openapi も要求を入力、応答を出力で出すため、
// z.object の要素は追加の項目を受け、strictObject だけが拒む（Zod と同じ合否）
function toSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { io }) as JsonSchema;
  return rest;
}

function maxItemsOf(op: OperationDef): number {
  return op.allOrNothing?.maxItems ?? MAX_ITEMS;
}

function pair(r: ReasonDef): ReasonPair {
  return { code: r.code, status: r.status };
}

// JSON Pointer の 1 つの段の書き方（RFC 6901。`~` を `~0`、`/` を `~1` にする）
function pointerToken(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function defPointer(name: string): string {
  return `#/$defs/${pointerToken(name)}`;
}

// 別の文書の中へ埋め込む形の $ref の付け替え。from（"#" なら文書の根）を指す参照とその下を指す参照を、to の下へ移す。
// z.toJSONSchema は自分へ戻る形を "#"、共有した形を "#/$defs/__schema0" のように根から指すため、
// 生成物の $defs の 1 つへ埋め込むと、付け替えなければ生成物全体や無い定義を指す
function rebaseRefs(value: unknown, from: string, to: string): unknown {
  if (Array.isArray(value)) return value.map((v) => rebaseRefs(v, from, to));
  if (value === null || typeof value !== "object") return value;
  const prefix = from === "#" ? "#/" : `${from}/`;
  // 代入で写すと、properties の __proto__ という項目は自身のプロパティにならず落ちる。すべての鍵を自身のプロパティとして組む
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      k === "$ref" && typeof v === "string" && (v === from || v.startsWith(prefix)) ? `${to}${v.slice(from.length)}` : rebaseRefs(v, from, to),
    ]),
  );
}

// 操作ごとの要素と結果の JSON Schema。形の未定は z.never() の {"not": {}}。
// 各形の中の $ref は、生成物の中でその形が置かれた $defs の場所を根に付け替える（形の中の $defs はその形の下に残す）
export function buildOperationSchemas(ops: readonly OperationDef[]): JsonSchemaDoc {
  const defs: Record<string, JsonSchema> = {};
  const put = (name: string, schema: JsonSchema) => {
    defs[name] = rebaseRefs(schema, "#", defPointer(name)) as JsonSchema;
  };
  for (const op of ops) {
    put(`${op.name}.item`, toSchema(shapeSchema(op.item), "input"));
    put(`${op.name}.result`, toSchema(resultShapeSchema(op), "output"));
  }
  return { $schema: JSON_SCHEMA_DRAFT, $defs: defs };
}

// zod-openapi は判別の鍵つきの和に type: "object" と discriminator を足す。z.toJSONSchema の出力（operations.schema.json）と
// 同じ値にそろえるため、足した 2 つを外す（OpenAPI 3.1 は JSON Schema 2020-12 をそのまま受ける）
function sameAsJsonSchema(ctx: { zodSchema: z.core.$ZodType; jsonSchema: Record<string, unknown> }): void {
  const def = ctx.zodSchema._zod.def;
  if (def.type !== "union" || !("discriminator" in def)) return;
  delete ctx.jsonSchema.type;
  delete ctx.jsonSchema.discriminator;
}

// 受け口 user の操作の OpenAPI 3.1.1。要素と結果の形は .meta({ id }) の名前で components.schemas に出る。
// 各操作の POST は、同じ対象の決まり（操作の定義の sameTarget）を仕様の拡張 x-same-target で持つ（API と MCP を使う人と AI が読む）
export function buildOpenApi(ops: readonly OperationDef[]): OpenApiDoc {
  const problem = problemBody.meta({ id: "problem" });
  const paths: Record<string, unknown> = {};
  for (const op of ops) {
    if (op.endpoint !== "user") continue;
    const item = shapeSchema(op.item).meta({ id: `${op.name}.item` });
    const result = resultShapeSchema(op).meta({ id: `${op.name}.result` });
    paths[op.route] = {
      post: {
        operationId: op.name,
        description: op.description_en,
        "x-same-target": op.sameTarget,
        requestBody: { required: true, content: { "application/json": { schema: itemsArray(item, maxItemsOf(op)) } } },
        responses: {
          200: { description: "results per item", content: { "application/json": { schema: z.array(result) } } },
          default: { description: "request error", content: { "application/problem+json": { schema: problem } } },
        },
      },
    };
  }
  return createDocument(
    {
      openapi: "3.1.1",
      info: { title: "nd-factory API", version: "1" },
      security: [{ bearer: [] }],
      paths: paths as Parameters<typeof createDocument>[0]["paths"],
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    },
    { override: sameAsJsonSchema },
  );
}

// 人だけでない利用者向けの操作の道具。入力は要素の配列の形、出力は結果の配列の形
export function buildMcpTools(ops: readonly OperationDef[], schemas: JsonSchemaDoc): McpToolDoc[] {
  return ops
    .filter((op) => op.endpoint === "user" && op.humanOnly !== "always")
    .map((op) => ({
      name: op.name,
      description: op.description_en,
      // 道具の入力も単独の文書のため、要素の形の $ref を生成物の $defs の場所から items の要素の場所へ付け替える。形の未定は {"not": {}}
      inputSchema: {
        type: "object",
        properties: {
          items: {
            type: "array",
            minItems: 1,
            maxItems: maxItemsOf(op),
            items: rebaseRefs(schemas.$defs[`${op.name}.item`] ?? { not: {} }, defPointer(`${op.name}.item`), "#/properties/items/items") as JsonSchema,
          },
        },
        required: ["items"],
      },
      // 道具の出力は単独の文書のため、結果の形の $ref を生成物の $defs の場所から outputSchema の items の場所へ付け替える
      outputSchema: {
        type: "array",
        items: rebaseRefs(schemas.$defs[`${op.name}.result`] ?? { not: {} }, defPointer(`${op.name}.result`), "#/items") as JsonSchema,
      },
      annotations: {
        readOnlyHint: op.access === "read",
        idempotentHint: op.idempotencyKey,
        destructiveHint: DESTRUCTIVE_VERBS.has(op.verb),
      },
    }));
}

export function buildRoutes(ops: readonly OperationDef[]): RouteDoc[] {
  return ops.map((op) => ({ method: "POST", path: op.route, operation: op.name, endpoint: op.endpoint }));
}

export function buildReasons(ops: readonly OperationDef[]): ReasonsDoc {
  const operations: Record<string, ReasonPair[]> = {};
  for (const op of ops) operations[op.name] = itemReasonsOf(op).map(pair);
  return { request: REQUEST_REASONS.map(pair), item: ITEM_REASONS.map(pair), operations };
}

export function buildPending(ops: readonly OperationDef[]): PendingDoc[] {
  const out: PendingDoc[] = [];
  for (const op of ops) {
    const pending = [op.item, op.result].find(isPending);
    if (pending) out.push({ operation: op.name, owner: pending.owner });
  }
  return out;
}

function seedOf(name: string): number {
  return Number.parseInt(createHash("sha256").update(name).digest("hex").slice(0, 8), 16);
}

type Bounds = { min?: number; max?: number; multipleOf?: number };
type Side = "upper" | "lower";

// 倍数かの判定は Zod の multipleOf と同じにする（Zod は小数の倍数を桁をそろえて照らし、0.3 を 0.1 の倍数とみなす）
function isMultipleOf(value: number, step: number): boolean {
  return z.number().multipleOf(step).safeParse(value).success;
}

// 倍数の k 倍を 10 進で組む。step を「整数の仮数 × 10 の指数」に分け、k × 仮数を整数で掛けてから指数を付けて読む。
// toFixed は 100 桁までしか書けず 1e-101 の倍数をゼロに丸めるため使わない（指数の書き方なら桁数に上限が無い）
function multipleAt(k: number, step: number): number {
  const [mantissa = "0", exponent = "0"] = step.toExponential().split("e");
  const fraction = mantissa.split(".")[1] ?? "";
  const digits = BigInt(mantissa.replace(".", ""));
  if (!Number.isSafeInteger(k)) return k * step;
  return Number(`${(BigInt(k) * digits).toString()}e${Number(exponent) - fraction.length}`);
}

// 端の値。上の端は上限（無ければ下限）、下の端は下限（無ければ上限）に寄せる。multipleOf があり端そのものが倍数でなければ、
// 範囲の内側で端に最も近い倍数へ丸める。小数の倍数は除算と乗算の誤差（0.3 / 0.1 = 2.9999…・3 * 0.1 = 0.3000…04）が出るため、
// 端そのものを Zod と同じ判定で先に照らし、丸めた値は倍数を 10 進で組んでから照らす
export function edgeOf(opts: Bounds | undefined, side: Side, fallback: () => number): number {
  const lo = opts?.min !== undefined && Number.isFinite(opts.min) ? opts.min : undefined;
  const hi = opts?.max !== undefined && Number.isFinite(opts.max) ? opts.max : undefined;
  const end = side === "upper" ? (hi ?? lo) : (lo ?? hi);
  if (end === undefined) return fallback();
  const step = opts?.multipleOf;
  if (!step || isMultipleOf(end, step)) return end;
  const towardLower = end === hi;
  const inRange = (v: number) => (lo === undefined || v >= lo) && (hi === undefined || v <= hi);
  const k = towardLower ? Math.floor(end / step) : Math.ceil(end / step);
  // 誤差で k が 1 つずれても拾えるよう、端に近い側から前後 1 つを照らす。各 k では 10 進で組んだ値を先に、浮動小数の積を次に照らす
  // （非正規化数の step は最短の 10 進表記が元の値とずれ、10 進で組むと倍数に応じて差が広がるため、積の方が範囲に収まることがある）
  const near = towardLower ? [k + 1, k, k - 1] : [k - 1, k, k + 1];
  for (const c of near) {
    for (const v of [multipleAt(c, step), c * step]) {
      if ((towardLower ? v <= end : v >= end) && inRange(v) && isMultipleOf(v, step)) return v;
    }
  }
  return multipleAt(k, step);
}

// 形の中の文字列の上限・下限の長さのうち最大のもの。境目の見本の文字列の元をこの長さにし、どの上限も満たせるようにする
function longestText(schema: z.core.$ZodType, seen = new Set<z.core.$ZodType>()): number {
  if (seen.has(schema)) return 0;
  seen.add(schema);
  let out = 0;
  const def = schema._zod.def as z.core.$ZodTypeDef & Record<string, unknown>;
  if (def.type === "string") {
    for (const c of (def.checks ?? []) as z.core.$ZodCheck[]) {
      const d = c._zod.def as { check: string; maximum?: number; minimum?: number; length?: number };
      for (const n of [d.maximum, d.minimum, d.length]) if (typeof n === "number" && Number.isFinite(n)) out = Math.max(out, n);
    }
  }
  for (const child of childrenOf(def)) out = Math.max(out, longestText(child, seen));
  return out;
}

function childrenOf(def: z.core.$ZodTypeDef & Record<string, unknown>): z.core.$ZodType[] {
  const out: z.core.$ZodType[] = [];
  const add = (v: unknown) => {
    if (v instanceof z.core.$ZodType) out.push(v);
    else if (Array.isArray(v)) for (const x of v) add(x);
  };
  if (def.type === "object") {
    for (const v of Object.values(def.shape as Record<string, unknown>)) add(v);
    add(def.catchall);
  } else if (def.type === "lazy") add((def.getter as () => unknown)());
  else for (const key of CHILD_KEYS) add(def[key]);
  return out;
}

// 中に形を持つ def のキー（object の shape と lazy の getter は別に読む）
const CHILD_KEYS = ["element", "innerType", "options", "left", "right", "items", "rest", "keyType", "valueType", "in", "out"] as const;

// 作り物の値だけを返す文字列の形。zod-schema-faker の custom は z.custom の形にしか効かず、メールの形は内部の randexp で作るため、
// 生成の前に形の木を写し、メール・アカウント ID・接頭辞の文字列をそれぞれの作り物の値の literal へ置き換える。
// ブランチの名前は先読みの否定（- で始まらないなど）を持ち、randexp は先読みを守らないので、同じく作り物の値にする
function fakeValueOf(def: z.core.$ZodTypeDef & Record<string, unknown>): string | null {
  if (def.type !== "string") return null;
  const formats = new Set<string>();
  const patterns = new Set<string>();
  if (typeof def.format === "string") formats.add(def.format);
  for (const c of (def.checks ?? []) as z.core.$ZodCheck[]) {
    const d = c._zod.def as { check: string; format?: string; pattern?: RegExp };
    if (d.check !== "string_format") continue;
    if (d.format) formats.add(d.format);
    if (d.pattern) patterns.add(d.pattern.source);
  }
  if (formats.has("email")) return FAKE_MAIL;
  if (patterns.has(AWS_ACCOUNT_ID.source)) return FAKE_ACCOUNT_ID;
  if (patterns.has(PREFIX_SHAPE.source)) return FAKE_PREFIX;
  if (patterns.has(BRANCH_NAME_SHAPE.source)) return FAKE_BRANCH;
  return null;
}

// 形が自分へ戻れるのは z.lazy と、shape に getter を持つ object だけである。この 2 つは子を写す前に写しを作って memo に入れ、
// 子は初めて読まれたときに写す。循環で戻ってきた枝も同じ写しを指すため、再帰の深い層まで作り物の値になる。
// 形の往復のテスト（tools/test/contracts-round-trip.test.ts）も、要素の見本をこの写しから作る
/** @internal */
export function withFakeValues(schema: z.core.$ZodType, memo = new Map<z.core.$ZodType, z.core.$ZodType>()): z.core.$ZodType {
  const known = memo.get(schema);
  if (known) return known;
  const def = schema._zod.def as z.core.$ZodTypeDef & Record<string, unknown>;
  const fakeValue = fakeValueOf(def);
  if (fakeValue !== null) {
    const literal = z.literal(fakeValue);
    memo.set(schema, literal);
    return literal;
  }
  const map = (v: unknown): unknown =>
    v instanceof z.core.$ZodType ? withFakeValues(v, memo) : Array.isArray(v) ? v.map(map) : v;
  const once = <T>(make: () => T): (() => T) => {
    let done = false;
    let value: T;
    return () => {
      if (!done) {
        value = make();
        done = true;
      }
      return value;
    };
  };
  const clone = (next: Record<string, unknown>) => (schema as z.ZodType).clone({ ...def, ...next } as z.core.$ZodTypeDef);
  if (def.type === "object") {
    const source = def.shape as Record<string, unknown>;
    const shape: Record<string, unknown> = {};
    for (const k of Object.keys(source)) {
      Object.defineProperty(shape, k, { get: once(() => map(source[k])), enumerable: true, configurable: true });
    }
    // catchall は自分を直に持てず（持つなら lazy か getter の object を挟み、それらはすぐ写しを返す）、先に写しても戻ってこない
    const copy = clone(def.catchall ? { shape, catchall: map(def.catchall) } : { shape });
    memo.set(schema, copy);
    return copy;
  }
  if (def.type === "lazy") {
    const getter = def.getter as () => z.core.$ZodType;
    const copy = clone({ getter: once(() => withFakeValues(getter(), memo)) });
    memo.set(schema, copy);
    return copy;
  }
  const next: Record<string, unknown> = {};
  let changed = false;
  for (const key of CHILD_KEYS) {
    if (!(key in def) || def[key] === undefined) continue;
    const value = def[key];
    const mapped = map(value);
    const same = Array.isArray(value) ? value.every((x, i) => x === (mapped as unknown[])[i]) : mapped === value;
    if (!same) changed = true;
    next[key] = mapped;
  }
  const out = changed ? clone(next) : schema;
  memo.set(schema, out);
  return out;
}

// 境目の見本の生成器。zod-schema-faker は組み込みの形の生成器を差し替える口を持たないため、
// 形の max・min を受け取る faker の関数（数・件数・文の長さ・有無）を、上の端か下の端へ寄せたものを渡す
function edgeFaker(base: Faker, side: Side, textLength: number): Faker {
  const number = Object.assign(Object.create(base.number) as Faker["number"], {
    int: (opts?: Bounds | number) => (typeof opts === "number" ? (side === "upper" ? opts : 0) : edgeOf(opts, side, () => base.number.int())),
    float: (opts?: Bounds | number) => (typeof opts === "number" ? (side === "upper" ? opts : 0) : edgeOf(opts, side, () => base.number.float())),
  });
  const helpers = Object.assign(Object.create(base.helpers) as Faker["helpers"], {
    multiple: <T>(fn: (v?: unknown, i?: number) => T, opts?: { count?: number | { min: number; max: number } }) => {
      const count = opts?.count;
      const n = typeof count === "number" ? count : side === "upper" ? (count?.max ?? 3) : (count?.min ?? 0);
      return Array.from({ length: n }, (_, i) => fn(undefined, i));
    },
  });
  // 下の端は空の文から始め、zod-schema-faker が下限の長さまで埋める
  const lorem = Object.assign(Object.create(base.lorem) as Faker["lorem"], {
    sentence: () => {
      if (side === "lower") return "";
      let text = base.lorem.sentence();
      while (text.length < textLength) text = `${text} ${base.lorem.sentence()}`;
      return text.slice(0, textLength);
    },
  });
  const datatype = Object.assign(Object.create(base.datatype) as Faker["datatype"], { boolean: () => side === "upper" });
  return Object.assign(Object.create(base) as Faker, { number, helpers, lorem, datatype });
}

// 結果の zod の形から見本を作る。種は操作の名前から決め、同じ版と同じ種で同じ値になる。
// 境目は上の端（文字列を上限の長さ・配列を上限の件数・数を上限）と下の端（下限）の 2 件
export function fakeExamples(op: OperationDef): Examples {
  if (isPending(op.result)) return { normal: [], edge: [] };
  const shape = withFakeValues(op.result);
  const s = seedOf(op.name);
  const textLength = Math.max(EDGE_TEXT_LENGTH, longestText(shape));
  try {
    setFaker(faker);
    seed(s);
    // 書いた後の反映先を持つ書き込みは、k 件目の書き込みに k 件目の成功の結果を返せるよう AFTER_ROWS 件作る
    const count = op.access === "write" && op.after.length > 0 ? AFTER_ROWS : NORMAL_COUNT;
    const normal = Array.from({ length: count }, () => fake(shape));
    const edge = (["upper", "lower"] as const).map((side) => {
      setFaker(edgeFaker(faker, side, textLength));
      seed(s);
      return fake(shape);
    });
    return { normal, edge };
  } finally {
    setFaker(faker);
  }
}

const NOT_FOUND = { ok: false, status: 404, reason: "not_found" } as const;

// 空の場面の結果。examples.empty を書いた操作は動詞によらずそれを使う。書かなければ list は空の一覧、get は 404、
// それ以外は null（空の場面が無い）。封筒が ok・items・next_cursor のほかに必須の項目を持つ list は examples.empty を必須にする
// （extraListKeysOf。書かなければ checkExamples が問題にする）
function emptyOf(op: OperationDef): unknown {
  if (op.examples && "empty" in op.examples) return op.examples.empty ?? null;
  if (op.verb === "get") return NOT_FOUND;
  if (op.verb !== "list") return null;
  return { ok: true, items: [], next_cursor: null };
}

const LIST_ENVELOPE_KEYS = new Set(["ok", "items", "next_cursor"]);

// 一覧の封筒が ok・items・next_cursor のほかに持つ必須の項目。空の一覧でのその値（件数・届いた番号など）は items と結びつきうる。
// 正常の見本から写すと items: [] と食い違い（total: 3 など）、しかも結果の形は通るため、生成で決めず examples.empty に書かせる
function extraListKeysOf(op: OperationDef): string[] {
  if (op.verb !== "list" || isPending(op.result)) return [];
  const shape: Record<string, z.core.$ZodType> = op.result.shape;
  return Object.entries(shape).filter(([k, v]) => !LIST_ENVELOPE_KEYS.has(k) && !z.safeParse(v, undefined).success).map(([k]) => k);
}

// 見本。examples を書いた場面はそれを、書かない場面は生成した値を使う
export function examplesOf(op: OperationDef): ExampleSet {
  const written = op.examples;
  const picked =
    written?.normal && written.edge
      ? { normal: written.normal, edge: written.edge }
      : (() => {
          const faked = fakeExamples(op);
          return { normal: written?.normal ?? faked.normal, edge: written?.edge ?? faked.edge };
        })();
  return {
    ...picked,
    empty: emptyOf(op),
    byRole: written?.byRole ?? null,
    after: written?.after ?? {},
    byProject: written?.byProject ?? null,
    refusals: written?.refusals ?? null,
  };
}

// 要素か結果のどちらかの形が未定なら作らない（buildPending と同じ判定。ダミーの送り手はその操作に 503 を返す）
export function buildDummy(op: OperationDef): DummyDoc | null {
  if (isPending(op.item) || isPending(op.result)) return null;
  const { normal, edge, empty, byRole, after, byProject, refusals } = examplesOf(op);
  const failures = itemReasonsOf(op).map((r) => ({ ok: false as const, status: r.status, reason: r.code }));
  return { operation: op.name, normal, empty, edge, failures, byRole, after: afterForDummy(after), byProject, refusals };
}

// ダミーへ書き出す書いた後の見本。ID 別の表の値は row と appended だけを写し、checkExamples が照らさないほかの項目を生成物に出さない
function afterForDummy(after: ExampleSet["after"]): DummyDoc["after"] {
  return Object.fromEntries(
    Object.entries(after).map(([key, sample]) => {
      if (Array.isArray(sample) || !isRow(sample)) return [key, sample];
      const table = Object.entries(sample).map(([id, c]: [string, unknown]) => {
        if (!isAfterChange(c)) return [id, c];
        return [id, "appended" in c ? { row: c.row, appended: c.appended } : { row: c.row }];
      });
      return [key, Object.fromEntries(table)];
    }),
  );
}

// 照らす文字列と数。オブジェクトはキーも含める（z.record の見本のキーにメールや ID が入りうる）
function leaves(value: unknown, out: Array<string | number> = []): Array<string | number> {
  if (typeof value === "string" || typeof value === "number") out.push(value);
  else if (Array.isArray(value)) for (const v of value) leaves(v, out);
  else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      leaves(v, out);
    }
  }
  return out;
}

const SECRET_PATTERNS = SECRET_SHAPES.valuePatterns.map((p) => ({ name: p.name, re: new RegExp(p.pattern, "u") }));
const TWELVE_DIGITS = /(?<!\d)\d{12}(?!\d)/g;
// UUID の形（ID の接頭辞の後ろも含む）。最終の組の 16 進 12 桁がすべて数字になることがあり、12 桁の数と見なさないよう照らす前に除く
const UUID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// メールらしい形だけを照らす（ローカル部があり、域名が `.` で区切られ英字の最上位を持つ）。
// `@acme/factory`・`pkg@1.2.3` は当たらず、末尾の句読点は域名に含めない
const MAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})(?![A-Za-z0-9-])/g;

// 作り物の域名か、その下位の域名
function isFakeMailDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  return d === FAKE_MAIL_DOMAIN || d.endsWith(`.${FAKE_MAIL_DOMAIN}`);
}

// 診断は違反の種類だけを返し、当たった値を含めない（本物のアカウント ID やメールが CI のログに残らないようにする）
function leafProblems(leaf: string | number): string[] {
  const text = String(leaf);
  const out: string[] = [];
  if (typeof leaf === "string") {
    for (const p of SECRET_PATTERNS) if (p.re.test(text)) out.push(`秘密の形 ${p.name} に当たる値がある`);
    for (const m of text.matchAll(MAIL)) {
      if (!isFakeMailDomain(m[1] ?? "")) out.push(`メールの域名が ${FAKE_MAIL_DOMAIN} でない`);
    }
  }
  for (const m of text.replace(UUID_SHAPE, " ").matchAll(TWELVE_DIGITS)) {
    if (m[0] !== FAKE_ACCOUNT_ID) out.push(`12 桁の数が ${FAKE_ACCOUNT_ID} でない`);
  }
  return out;
}

// 形に合わない理由は誤りの種類（Zod の issue の code）だけにする。prettifyError は値やレコードの鍵を含みうるため使わない
function shapeProblem(error: z.ZodError): string {
  const codes = [...new Set(error.issues.map((i) => i.code))];
  return `結果の形に合わない（${codes.join("・")}）`;
}

// 生成物に出る形。入力欄（fields）と要素（item）は入力のモード、結果は出力のモードで出す（buildOperationSchemas・buildInputFields と同じ）
function publishedSchemasOf(op: OperationDef): Array<[ExampleScene, z.ZodType, "input" | "output"]> {
  const out: Array<[ExampleScene, z.ZodType, "input" | "output"]> = [];
  if (op.fields !== null) out.push(["schema.fields", op.fields, "input"]);
  out.push(["schema.item", shapeSchema(op.item), "input"], ["schema.result", resultShapeSchema(op), "output"]);
  return out;
}

// 形の名前を鍵に持つ欄。値はどれも形で、鍵は項目の名前（生成物にそのまま出る）
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

// 生成物の JSON Schema に出る文字列と数の種類。診断にはこの種類と、種類ごとの位置だけを載せる
type SchemaStringKind = "形の定数・列挙値" | "形の項目名" | "形の欄の名前" | "形の文字列・数（説明・形の決まり・拡張のメタデータなど）";

// JSON Schema に出る文字列と数を種類ごとに集める。const・enum・default・examples の値（オブジェクトの値は鍵も含める）、
// properties などの鍵（入力欄の名前）、ほかの欄の名前（.meta() の example や拡張のメタデータの鍵を含む）、
// ほかの欄の文字列と数（description・pattern・title・required・拡張のメタデータの値など）。どれも生成物にそのまま出る
function schemaStringsOf(schema: unknown, out: Array<[SchemaStringKind, string | number]> = []): Array<[SchemaStringKind, string | number]> {
  if (typeof schema === "string" || typeof schema === "number") {
    out.push(["形の文字列・数（説明・形の決まり・拡張のメタデータなど）", schema]);
    return out;
  }
  if (Array.isArray(schema)) {
    for (const s of schema) schemaStringsOf(s, out);
    return out;
  }
  if (schema === null || typeof schema !== "object") return out;
  for (const [k, v] of Object.entries(schema)) {
    if (k === "const" || k === "enum" || k === "default" || k === "examples") {
      for (const leaf of leaves(v)) out.push(["形の定数・列挙値", leaf]);
    } else if (k === "required" && Array.isArray(v) && v.every((name) => typeof name === "string")) {
      // required の要素は properties の鍵と同じ入力欄の名前なので、項目名として数える
      for (const name of v) out.push(["形の項目名", name]);
    } else if (SCHEMA_MAPS.has(k) && v !== null && typeof v === "object" && !Array.isArray(v)) {
      for (const [name, child] of Object.entries(v)) {
        out.push(["形の項目名", name]);
        schemaStringsOf(child, out);
      }
    } else {
      out.push(["形の欄の名前", k]);
      schemaStringsOf(v, out);
    }
  }
  return out;
}

// 例外の種類だけ（Error の name）。メッセージは .meta({ id }) の値などを含みうるため、診断に載せない
export function errorKindOf(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}

// 見本を結果の形・秘密の形・作り物の値の決まりで照らす。問題が 1 つでもあれば生成は書かない
export function checkExamples(ops: readonly OperationDef[]): ExampleProblem[] {
  const problems: ExampleProblem[] = [];
  for (const op of ops) {
    // 生成物（input-fields.md・操作の JSON Schema・OpenAPI・MCP の道具）に出る形の定数・列挙値・項目名・説明などの文字列を、見本と同じ決まりで照らす。
    // 判別値は afterSampleKey が %XX に替えて見本名にするため見本名の照らしでは見落とし、判別に使わない項目の z.literal・z.enum、
    // 入力欄の名前、.describe() の説明、正規表現は見本に出ないことがある。
    // 診断には値でなく、場面・値の種類・その場面で初めて照らす同じ種類の値の中での位置を載せる
    const seen = new Map<SchemaStringKind, Set<string | number>>();
    for (const [scene, schema, io] of publishedSchemasOf(op)) {
      let json: JsonSchema;
      try {
        json = toSchema(schema, io);
      } catch (e) {
        // JSON Schema に出せない形は、ここで止める。後段の組み立てが同じ変換を繰り返すと、例外のメッセージ（.meta({ id }) の値などを含みうる）が
        // 標準エラーに出るため。診断には操作名・場面・例外の種類だけを載せる
        problems.push({ operation: op.name, scene, index: 0, problem: `形を JSON Schema に変換できない（${errorKindOf(e)}）` });
        continue;
      }
      // 要素の形は入力欄の形を含むため、同じ値は最初に出た形でだけ照らす。位置は、その場面で初めて照らす同じ種類の値の中で 0 から数える
      const fresh = new Map<SchemaStringKind, Array<string | number>>();
      for (const [kind, value] of schemaStringsOf(json)) {
        const known = seen.get(kind) ?? new Set<string | number>();
        seen.set(kind, known);
        if (known.has(value)) continue;
        known.add(value);
        fresh.set(kind, [...(fresh.get(kind) ?? []), value]);
      }
      for (const [kind, values] of fresh) {
        values.forEach((value, index) => {
          for (const p of leafProblems(value)) problems.push({ operation: op.name, scene, index, problem: `${kind}: ${p}` });
        });
      }
    }
    if (isPending(op.result)) continue;
    const schema = resultSchemaOf(op);
    const examples = examplesOf(op);
    const extra = extraListKeysOf(op);
    // 項目の名前は診断に載せない（キーもメールや ID でありえ、見本の照らしでは伏せる値を CI のログに残さない）
    if (extra.length > 0 && !(op.examples && "empty" in op.examples)) {
      problems.push({ operation: op.name, scene: "empty", index: 0, problem: `一覧の封筒が ok・items・next_cursor のほかに必須の項目を持つため、examples.empty を書く` });
    }
    // 一覧の書いた後の行と変えた後の行は一覧の要素の形で、1 件の読み出しの書いた後の見本は結果の形で照らす
    const rowSchema = listRowShapeOf(op) ?? schema;
    const scenes: Array<[ExampleScene, unknown[], z.ZodType]> = [
      ["normal", examples.normal, schema],
      ["edge", examples.edge, schema],
      ["empty", examples.empty === null ? [] : [examples.empty], schema],
    ];
    if (examples.byRole) {
      scenes.push(["byRole.owner", examples.byRole.owner, schema], ["byRole.member", examples.byRole.member, schema]);
    }
    // 鍵も秘密の形と作り物の値の決まりで照らす。診断には鍵の値でなく位置を載せる
    const keyProblems = (scene: ExampleScene, keys: readonly string[]) =>
      keys.forEach((key, index) => {
        for (const p of leafProblems(key)) problems.push({ operation: op.name, scene, index, problem: `見本の鍵: ${p}` });
      });
    const byProject = Object.entries(examples.byProject ?? {});
    keyProblems("byProject", byProject.map(([key]) => key));
    byProject.forEach(([, values], n) => scenes.push([`byProject.${n}`, values, schema]));
    keyProblems("refusals", Object.keys(examples.refusals ?? {}));
    const after = Object.entries(examples.after);
    keyProblems("after", after.map(([key]) => key));
    after.forEach(([, sample], n) => {
      // 形の違う値（ID 別の見本に置いた文字列など）は、プロパティを読む前に断ち、値を含まない診断だけを返す
      if (!Array.isArray(sample) && !isRow(sample)) {
        problems.push({ operation: op.name, scene: `after.${n}`, index: 0, problem: "書いた後の見本が、並びでも ID 別の表でもない" });
        return;
      }
      if (!Array.isArray(sample)) keyProblems(`after.${n}.keys`, Object.keys(sample));
      const values = Array.isArray(sample)
        ? sample
        : Object.values(sample).flatMap((c: unknown, index) => {
            if (!isAfterChange(c)) {
              problems.push({ operation: op.name, scene: `after.${n}`, index, problem: "ID 別の見本の値が { row, appended? } の形でない" });
              return [];
            }
            // ほかの項目は照らさずに生成物へ出すことになるため、持たせない。診断には項目の名前も値も載せない
            if (Object.keys(c).some((k) => !CHANGE_KEYS.has(k))) {
              problems.push({ operation: op.name, scene: `after.${n}`, index, problem: "ID 別の見本の値が row・appended のほかの項目を持つ" });
            }
            return "appended" in c ? [c.row, c.appended] : [c.row];
          });
      scenes.push([`after.${n}`, values, rowSchema]);
    });
    for (const [scene, values, against] of scenes) {
      values.forEach((value, index) => {
        const add = (problem: string) => problems.push({ operation: op.name, scene, index, problem });
        const parsed = against.safeParse(value);
        if (!parsed.success) add(shapeProblem(parsed.error));
        for (const leaf of leaves(value)) for (const p of leafProblems(leaf)) add(p);
      });
    }
    byProject.forEach(([key, values], n) => {
      values.forEach((value, index) => {
        if (rowsOf(value).some((r) => r["project_id"] !== key)) {
          problems.push({ operation: op.name, scene: `byProject.${n}`, index, problem: "一覧の行の project_id がプロジェクト別の見本の鍵と違う" });
        }
      });
    });
  }
  return problems;
}

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 変えた後の見本の 1 件が持てる項目
const CHANGE_KEYS = new Set(["row", "appended"]);

// 変えた後の見本の 1 件が { row, appended? } の形か
function isAfterChange(value: unknown): value is AfterChange {
  return isRow(value) && "row" in value;
}

// 一覧の結果の行
function rowsOf(result: unknown): Row[] {
  if (!isRow(result) || !Array.isArray(result["items"])) return [];
  return result["items"].filter(isRow);
}

// 書いた後の反映先と読み出しの側の見本を照らす（設計の「ダミーのクエリパラメータ」）。
// 読み出しが表にあるか、判別値の枝ごとに見本があるかを照らし、見本ごとに反映先の種類（afterKindOf。ダミーの選び方と同じ規則）で次を照らす。
// 行を作る反映先（create）は、k 件目の成功の結果と読み出しの側の k 件目の見本が、createdIdsOf の取り方（一覧は行の ID、1 件の読み出しは反映先の項目）で同じ ID か。
// 既にある行を変える一覧の反映先は、見本の鍵が一覧に現れうる行の ID とそろい、足す行が鍵の行を指すか。プロジェクト別の一覧でプロジェクトの ID を
// 反映先にするなら、鍵の行ごとにダミーが選べる成功の結果があるか（checkModifyResults）。
// 既にある対象を変える 1 件の読み出しの反映先は、見本があり、並びの見本はどれも反映先の項目に対象の ID を持ち、その ID が重ならないか
export function checkAfter(ops: readonly OperationDef[]): ExampleProblem[] {
  const problems: ExampleProblem[] = [];
  const byName = new Map(ops.map((op) => [op.name, op]));
  const readOf = readOfTable(byName);
  for (const write of ops) {
    write.after.forEach((target, index) => {
      const add = (problem: string) => problems.push({ operation: write.name, scene: "after", index, problem });
      const read = byName.get(target.read);
      // 未登録の名前は操作の表に無い値（誤って貼った秘密の値や実際の端点でありうる）なので、診断に載せず位置（index）だけを書く
      if (read === undefined) {
        add("書いた後の反映先の読み出し（after.read）が操作の表に無い");
        return;
      }
      // 反映先の項目の形は defineOperation が照らす
      const path = afterPathOf(target.target);
      if (path === null) return;
      const after = examplesOf(read).after;
      const list = read.verb === "list";
      const rowField = listRowIdFieldOf(read);
      const rowProblem = listRowProblemOf(read, list, rowField);
      if (rowProblem !== null) {
        add(rowProblem);
        return;
      }
      // プロジェクト別の見本を持つ一覧は、作る行・変えた後の行・足す行がどのプロジェクトの行かを project_id で照らす
      const ctx: AfterCheck = { write, target, read, after, list, path, rowField, projects: list ? projectsOf(read) : null, readOf, add };
      for (const sampleKey of afterSampleKeysOf(write, target)) checkAfterSample(ctx, sampleKey);
    });
  }
  return problems;
}

type AfterSampleKey = { key: string; label: string; value?: DiscriminatorValue };

// 診断には見本の名前（判別値を含む）を載せず、書き込みの名前と判別値の位置を載せる。判別値に誤って置いた秘密の値を CI の記録に出さない
function afterSampleKeysOf(write: OperationDef, target: AfterTarget): AfterSampleKey[] {
  return target.discriminator === undefined
    ? [{ key: afterSampleKey(write.name), label: write.name }]
    : discriminatorValuesOf(write.fields).map((v, i) => ({ key: afterSampleKey(write.name, v), label: `${write.name} の判別値の ${i + 1} 個目`, value: v }));
}

// 一覧の読み出しの行自身の ID の項目の誤り。誤りが無ければ null
function listRowProblemOf(read: OperationDef, list: boolean, rowField: string | null): string | null {
  if (!list) return null;
  if (rowField === null) return `${read.name} の一覧の行自身の ID の項目が 1 つに決まらない（一覧の操作の定義に rowId で行自身の ID の項目を書く）`;
  // ダミーは行の ID を文字列で読むため、行のどの枝でも必ずある文字列であることを求める（rowId を書かずに決めた項目も照らす）
  const rowShape = listRowShapeOf(read);
  if (rowShape !== null && !isStringIdAt(rowShape, [rowField])) return `${read.name} の一覧の行自身の ID の項目が、行の形のどの枝でも必ずある文字列でない`;
  return null;
}

type AfterCheck = {
  write: OperationDef;
  target: AfterTarget;
  read: OperationDef;
  after: ExampleSet["after"];
  list: boolean;
  path: AfterPath;
  rowField: string | null;
  projects: ReadonlySet<string> | null;
  readOf: AfterReadOf;
  add: (problem: string) => void;
};

function isMalformedAfterSample(sample: unknown): boolean {
  return !Array.isArray(sample) && (!isRow(sample) || !Object.values(sample).every(isAfterChange));
}

// 見本 1 つを、反映先の種類（afterKindOf）ごとに照らす
function checkAfterSample(ctx: AfterCheck, { key, label, value }: AfterSampleKey): void {
  const { write, target, read, after, list, path, rowField, projects, readOf, add } = ctx;
  const sample = after[key];
  if (sample === undefined) {
    add(`${target.read} に ${label} の書いた後の見本が無い`);
    return;
  }
  // 形の違う見本は checkExamples が診断する。ここではプロパティを読まずに飛ばす
  if (isMalformedAfterSample(sample)) return;
  if (Array.isArray(sample) && afterKindOf(list, path, sample) === "create") {
    const ids = createdIdsOf(list, rowField, path);
    checkCreated(write, sample, ids.made, ids.seen, add);
    if (projects !== null) checkCreatedProjects(write, sample, projects, path, add);
  } else if (list && !Array.isArray(sample)) {
    checkModified(read, after, sample, rowField ?? "", target.appendedRef, projects, add);
    checkChangedRowInput(write, target, rowField ?? "", value, label, add);
    if (projects !== null && path.field === PROJECT_FIELD) checkModifyResults(write, target, value, readOf, add);
  } else if ((Array.isArray(sample) ? sample.length : Object.keys(sample).length) === 0) {
    add(`${target.read} の ${label} の書いた後の見本が空`);
  } else if (Array.isArray(sample)) {
    checkTargeted(sample, createdIdsOf(false, null, path).seen, `${target.read} の ${label}`, add);
  } else {
    checkKeyedTargets(sample, readTargetIdFieldOf(read), `${target.read} の ${label}`, add);
  }
}

// 行を作る書き込み: k 件目の成功の結果から取った ID と、読み出しの側の k 件目の見本から取った ID が同じ。
// 一覧は結果の item と行の、それぞれの行の ID を比べる。1 件の読み出しは、反映先に指定した結果の項目と、読み出しの側の見本の同じ項目を比べる。
// ダミーは成功の結果の ID で見本を引くため、k 件の成功の結果の ID は重ならない
function checkCreated(
  write: OperationDef,
  shown: readonly unknown[],
  madeIdOf: (result: unknown) => string | null,
  seenIdOf: (sample: unknown) => string | null,
  add: (problem: string) => void,
): void {
  const results = examplesOf(write).normal;
  // ダミーは k 件目の書き込みに k 件目の見本を当て、AFTER_ROWS 件を超える書き込みは 503 にするため、それより後の見本は使われない
  if (shown.length > AFTER_ROWS) add(`読み出しの側の見本が ${AFTER_ROWS} 件を超える（${AFTER_ROWS + 1} 件目より後はダミーが返さない）`);
  const made = new Set<string>();
  for (let k = 0; k < AFTER_ROWS; k++) {
    const id = madeIdOf(results[k]);
    const seen = seenIdOf(shown[k]);
    if (id === null || seen === null) add(`${k + 1} 件目の書き込みの成功の結果か、読み出しの側の ${k + 1} 件目の見本が無い`);
    else if (id !== seen) add(`${k + 1} 件目の書き込みの成功の結果と、読み出しの側の ${k + 1} 件目の見本の ID が違う`);
    else if (made.has(id)) add(`${k + 1} 件目の書き込みの成功の結果の ID が、前の件目の結果と重なる`);
    if (id !== null) made.add(id);
  }
}

// 対象の ID をアイテムから取る 1 件の読み出しの並びの見本: ダミーは、反映先の項目の item の値が読み出しの対象の ID と同じ見本を引く。
// どの見本もその項目に ID を持ち、ID が重ならない（重なると、後の見本が引かれない）
function checkTargeted(shown: readonly unknown[], idOf: (sample: unknown) => string | null, label: string, add: (problem: string) => void): void {
  const ids = new Set<string>();
  shown.forEach((sample, k) => {
    const id = idOf(sample);
    if (id === null) add(`${label} の書いた後の ${k + 1} 件目の見本が、反映先の項目に対象の ID を持たない`);
    else if (ids.has(id)) add(`${label} の書いた後の ${k + 1} 件目の見本の対象の ID が、前の件目の見本と重なる`);
    if (id !== null) ids.add(id);
  });
}

// 1 件の読み出しの対象自身の ID の項目の名前。操作の定義が targetId で示していれば、それを使う。
// 示していなければ、読み出しのアイテム（入力）の ID の項目のうち、結果の定義の item にもあるものを使う。
// 読み出しはこの項目で対象を指すので、結果の item の同じ項目が対象自身の ID である。
// 結果の item のほかの ID の項目（previous_review_id のような参照先の ID）は対象自身を表さないので使わない。
// 所属先の ID（project_id など）も入出力の両方にあると 1 つに決まらないので null を返す（照らせないため、targetId を書かせる）
function readTargetIdFieldOf(read: OperationDef): string | null {
  if (read.targetId !== null) return read.targetId;
  if (isPending(read.item) || isPending(read.result) || !(read.result instanceof z.ZodObject)) return null;
  const inResult = new Set(idFieldsOfShape((read.result.shape as Record<string, unknown>)["item"]));
  const fields = idFieldsOfShape(read.item).filter((f) => inResult.has(f));
  return fields.length === 1 ? (fields[0] ?? null) : null;
}

// 行の ID を鍵にした 1 件の読み出しの見本: ダミーは、書き込みの対象の ID（反映先の項目の値）を鍵に見本を引いて返す。
// 見本の行の、読み出しの対象自身の ID の項目（readTargetIdFieldOf）の item の値が鍵と同じかで照らす。
// 書き込みの反映先の項目の名前（target_review_id など）は、読み出しの結果の項目の名前（review_id など）と違ってよいため使わない。
// 違うと、ある対象を変えた後に別の対象の見本を返す。診断には鍵の値でなく位置を載せる
function checkKeyedTargets(table: Record<string, AfterChange>, idField: string | null, label: string, add: (problem: string) => void): void {
  if (idField === null) {
    add(`${label} の読み出しの対象自身の ID の項目が 1 つに決まらない（読み出しの操作の定義に targetId で対象自身の ID の項目を書く）`);
    return;
  }
  Object.entries(table).forEach(([key, change], k) => {
    if (resultItemFieldOf(change.row, idField) !== key) {
      add(`${label} の書いた後の ${k + 1} 個目の見本の鍵が、見本の行の、読み出しの対象自身の ID の項目の値と違う`);
    }
  });
}

// 一覧の読み出しが返せる見本の行。ダミーの読み出し（pickRead）が元にする見本と同じで、プロジェクト別の見本のすべてと、
// 役割別の見本があればその両方の役割の、無ければ normal の行である
function listedRowsOf(read: OperationDef): Row[] {
  const examples = examplesOf(read);
  const base = examples.byRole === null ? examples.normal : [...examples.byRole.owner, ...examples.byRole.member];
  return [...Object.values(examples.byProject ?? {}).flat(), ...base].flatMap(rowsOf);
}

// 既にある行を変える書き込み: 鍵が、一覧に現れうる行（読み出しが返せる見本の行と、行を作る書き込みの行）の ID とそろう。
// 各鍵の変えた後の行は、行自身の ID の項目（rowField）の値が鍵と同じ。足す行は、参照先の項目（反映先の appendedRef）の値が鍵と同じ
// 作る行の見本は、ダミーが返す先頭の AFTER_ROWS 件だけを数える（それより後は checkCreated が見本の位置で診断する）。
// 足す行は、行自身の ID を持ち、その ID が一覧に現れうる行とも、ほかの足す行とも重ならない（重なると、読み直した一覧で別々の行として扱えない）。
// プロジェクト別の見本を持つ一覧（projects が null でない）は、変えた後の行が元の行と、足す行が変えた後の行と同じ project_id を持つ
function checkModified(
  read: OperationDef,
  after: ExampleSet["after"],
  table: Record<string, AfterChange>,
  rowField: string,
  appendedRef: string | undefined,
  projects: ReadonlySet<string> | null,
  add: (problem: string) => void,
): void {
  const created = Object.values(after)
    .filter((v): v is unknown[] => Array.isArray(v))
    .flatMap((v) => v.slice(0, AFTER_ROWS));
  const rows = [...listedRowsOf(read), ...created].filter(isRow);
  const ids = new Set(rows.map((r) => rowIdOf(r, rowField)).filter((id): id is string => id !== null));
  const projectOfId = new Map(rows.flatMap((r) => {
    const id = rowIdOf(r, rowField);
    return id === null ? [] : [[id, projectOf(r)] as const];
  }));
  const appendedIds = new Set<string>();
  const keys = new Set(Object.keys(table));
  const missing = [...ids].filter((id) => !keys.has(id)).length;
  const extra = [...keys].filter((key) => !ids.has(key)).length;
  if (missing > 0) add(`一覧に現れうる行のうち ${missing} 行に、変えた後の見本の鍵が無い`);
  if (extra > 0) add(`変えた後の見本の鍵のうち ${extra} 個が、一覧に現れうる行を指さない`);
  Object.entries(table).forEach(([key, change], k) => {
    if (rowIdOf(change.row, rowField) !== key) add(`変えた後の見本の ${k + 1} 個目の行の、行自身の ID が鍵と違う`);
    if (projects !== null && projectOfId.has(key) && projectOf(change.row) !== projectOfId.get(key)) {
      add(`変えた後の見本の ${k + 1} 個目の行の project_id が、元の行の project_id と違う`);
    }
    if (!("appended" in change)) return;
    if (appendedRef === undefined) add(`変えた後の見本の ${k + 1} 個目が足す行を持つが、書き込みの反映先に足す行の参照先の項目（appendedRef）が無い`);
    else if (rowIdOf(change.appended, appendedRef) !== key) add(`変えた後の見本の ${k + 1} 個目の足す行の、参照先の項目の値が鍵と違う`);
    const appendedId = rowIdOf(change.appended, rowField);
    if (appendedId === null) add(`変えた後の見本の ${k + 1} 個目の足す行が、行自身の ID を持たない`);
    else if (ids.has(appendedId)) add(`変えた後の見本の ${k + 1} 個目の足す行の、行自身の ID が、一覧に現れうる行の ID と重なる`);
    else if (appendedIds.has(appendedId)) add(`変えた後の見本の ${k + 1} 個目の足す行の、行自身の ID が、前の足す行の ID と重なる`);
    if (appendedId !== null) appendedIds.add(appendedId);
    if (projects !== null && projectOf(change.appended) !== projectOf(change.row)) {
      add(`変えた後の見本の ${k + 1} 個目の足す行の project_id が、変えた後の行の project_id と違う`);
    }
  });
}

// 反映先の読み出しの材料（after-pool.ts の AfterReadOf）を、操作の定義の見本から組む。ダミーは生成したダミーから同じ形で組む。
// 書いた後の見本とプロジェクト別の見本だけを使うため、正常と境界の見本を作る examplesOf を通さず、手書きの見本から直に読む
function readOfTable(byName: ReadonlyMap<string, OperationDef>): AfterReadOf {
  return (name) => {
    const read = byName.get(name);
    if (read === undefined) return undefined;
    return { list: read.verb === "list", rowField: listRowIdFieldOf(read), after: read.examples?.after ?? {}, byProject: read.examples?.byProject ?? null };
  };
}

// 一覧の既にある行を変える書き込み: 判別値の枝の入力の形が、一覧の行自身の ID の項目（rowField）と同じ名前の項目を、必ずある文字列として持つ。
// ダミーは変える行の ID をこの項目から取る（after-pool.ts の changedRowIdOf）ため、無いと一覧の行の更新がいつも 503 になる。
// 判別値（value）があれば、その判別値の枝だけを照らす
function checkChangedRowInput(
  write: OperationDef,
  target: AfterTarget,
  rowField: string,
  value: DiscriminatorValue | undefined,
  label: string,
  add: (problem: string) => void,
): void {
  if (isPending(write.item)) return;
  const item = write.item;
  const branches =
    value !== undefined && item instanceof z.ZodDiscriminatedUnion
      ? (item.options as readonly z.ZodObject[]).filter((o) => branchHasDiscriminator(o, String(item.def.discriminator), value))
      : [];
  const shapes: z.ZodType[] = branches.length > 0 ? branches : [item];
  if (shapes.every((shape) => isStringIdAt(shape, [rowField]))) return;
  // rowId の欄に誤って貼った秘密の値を CI の記録に出さないため、項目の名前（rowField）は載せず、操作の名前と反映先の位置（index）で示す
  add(`${label} の入力の形が、${target.read} の一覧の行自身の ID の項目（一覧の操作の定義の rowId）を必ずある文字列として持たない（変える行の ID を取れず、その行の更新がいつも 503 になる）`);
}

type ChangingTarget = ResolvedTarget & { sample: Record<string, AfterChange>; rowField: string };

// 1 つの入力で同時に変える行の組。どの更新先の行も、入力の project_id と同じプロジェクトの行である（ほかのプロジェクトの行は読み直した一覧に出ない）。
// at は診断に載せる、更新先ごとの見本の位置
type ChangedRowCombo = { project: string; ids: Record<string, string>; at: string[] };

// 更新先ごとに変えた後の見本の行を 1 つずつ選んだ、同じプロジェクトの行の組のすべて。行自身の ID の項目の名前が同じ更新先どうしは、同じ行だけを組にする
function changedRowCombosOf(write: OperationDef, targets: readonly ChangingTarget[]): ChangedRowCombo[] {
  let combos: { project: string | null; ids: Record<string, string>; at: string[] }[] = [{ project: null, ids: {}, at: [] }];
  for (const t of targets) {
    const where = targets.length === 1 ? "" : `${write.after.indexOf(t.target) + 1} 個目の反映先の`;
    combos = combos.flatMap((c) =>
      Object.entries(t.sample).flatMap(([key, change], k) => {
        const project = isAfterChange(change) ? projectOf(change.row) : null;
        if (project === null || (c.project !== null && c.project !== project)) return [];
        const same = c.ids[t.rowField];
        if (same !== undefined && same !== key) return [];
        return [{ project, ids: { ...c.ids, [t.rowField]: key }, at: [...c.at, `${where}変えた後の見本の ${k + 1} 個目の行`] }];
      }),
    );
  }
  return combos.flatMap((c) => (c.project === null ? [] : [{ project: c.project, ids: c.ids, at: c.at }]));
}

// 書き込みの入力の形が、判別値（value）の枝で、組の値（values の項目ごとの値）をすべて受け付けるか。
// value は判別値（branchDiscriminatorValues の型を変えない値）で、型も含めて同じ値を取る枝を選ぶことにだけ使う。values には判別の鍵を含めない。
// 判別つきの union は value の枝（value が無ければどれかの枝）の、各項目の形で照らす。枝が値を受け付けない組（枝ごとに受け付ける ID が違う定義など）は、
// 利用者が入力できないため成功の見本を求めない。項目の形を読めない入力（形の未定・strictObject でも判別つきの union でもない形）は受け付けるものとみなす
function inputAccepts(write: OperationDef, value: DiscriminatorValue | undefined, values: Record<string, unknown>): boolean {
  if (isPending(write.item)) return true;
  const item: z.ZodType = write.item;
  let branches: readonly z.ZodObject[];
  if (item instanceof z.ZodDiscriminatedUnion) {
    const key = String(item.def.discriminator);
    const options = item.options as readonly z.ZodObject[];
    branches = value === undefined ? options : options.filter((o) => branchHasDiscriminator(o, key, value));
  } else if (item instanceof z.ZodObject) {
    branches = [item];
  } else {
    return true;
  }
  return branches.some((branch) =>
    Object.entries(values).every(([field, v]) => {
      const shape: unknown = (branch.shape as Record<string, unknown>)[field];
      return shape instanceof z.ZodType && shape.safeParse(v).success;
    }),
  );
}

// プロジェクト別の見本を持つ一覧で、プロジェクトの ID を反映先にして既にある行を変える書き込み: 1 つの入力で変える行の組ごとに、
// その行を更新するアイテム（判別値はこの見本の判別値、各更新先の行自身の ID は組の行の鍵。item.project_id を反映先にする書き込みでは、
// project_id は変えた後の行の値）について、
// ダミーが選べる成功の結果の候補（after-pool.ts の successCandidatesOf。ダミーと同じ規則）が 1 件以上ある。
// 行自身の ID の項目が違う複数の一覧を同時に変える書き込みは、更新先ごとの行の、同じプロジェクトの組み合わせのうち、
// 判別値の枝の入力の形が受け付けるもの（inputAccepts）をすべて照らす
// （更新先ごとに 1 行ずつ照らすと、入力の形が受け付ける別の組み合わせの候補の有無を見逃す。入力で指定できない組み合わせは照らさない）。
// 候補の規則は、判別値ごとに反映先の種類を決め、行を作る反映先があれば先頭の AFTER_ROWS 件に絞り、作る先のプロジェクトの条件と変える行の条件をすべて当てる。
// 無いと、一覧に出たその行の組を更新するたびに要求全体の 503 になる。同じ組を 1 度だけ照らすよう、更新先のうち最初のもの（current がそれのとき）で照らす。
// 診断には鍵の値でなく位置を載せる
function checkModifyResults(
  write: OperationDef,
  current: AfterTarget,
  value: DiscriminatorValue | undefined,
  readOf: AfterReadOf,
  add: (problem: string) => void,
): void {
  // 判別の鍵は、どの反映先でも入力欄の同じ判別の鍵（checkAfter が照らす）。この見本が判別値を持たなければ、ほかの反映先の判別値をすべて試す
  const discriminators = [...new Set(write.after.flatMap((t) => (t.discriminator === undefined ? [] : [t.discriminator])))];
  const values = value !== undefined ? [value] : discriminators.length > 0 ? discriminatorValuesOf(write.fields) : [undefined];
  const normal = examplesOf(write).normal;
  // 入力の project_id は、アイテムの project_id を反映先にする書き込みだけが持つ（成功の結果から取る書き込みの入力は持たなくてよい）
  const projectFromItem = write.after.some((t) => {
    const p = afterPathOf(t.target);
    return p !== null && p.side === "item" && p.field === PROJECT_FIELD;
  });
  const reported = new Set<string>();
  for (const v of values) {
    const base: Record<string, unknown> = {};
    if (v !== undefined) for (const d of discriminators) base[d] = v;
    const changing = resolvedTargetsOf(write, base, readOf).filter(
      (t): t is ChangingTarget => t.byProject && t.kind === "modify" && t.sample !== undefined && !Array.isArray(t.sample) && t.rowField !== null,
    );
    if (changing[0]?.target !== current) continue;
    for (const combo of changedRowCombosOf(write, changing)) {
      const input: Record<string, unknown> = projectFromItem ? { [PROJECT_FIELD]: combo.project, ...combo.ids } : { ...combo.ids };
      // 書き込みの入力の形が、この判別値の枝でこの組の値を受け付けなければ、利用者はこの組を更新できないため照らさない。
      // 判別値は枝の選択（inputAccepts の value）にだけ使い、項目の形では照らさない
      if (!inputAccepts(write, v, input)) continue;
      const item = { ...base, ...input };
      const { creates, pool } = successCandidatesOf(write, item, normal, readOf);
      if (pool.length > 0) continue;
      const where = creates ? `normal の先頭 ${AFTER_ROWS} 件のうち、作る先と変える行の条件をすべて満たすもの` : "normal";
      const problem = `${combo.at.join("と")}に合う成功の結果が、書き込みの見本（${where}）に無い（その行の更新がいつも 503 になる）`;
      if (reported.has(problem)) continue;
      reported.add(problem);
      add(problem);
    }
  }
}

// 一覧のプロジェクト別の見本の鍵。プロジェクト別の見本を持たなければ null
function projectsOf(read: OperationDef): ReadonlySet<string> | null {
  const byProject = examplesOf(read).byProject;
  return byProject === null ? null : new Set(Object.keys(byProject));
}

// プロジェクト別の見本を持つ一覧へ行を作る書き込み: ダミーが返す先頭の AFTER_ROWS 件の見本の行が、プロジェクト別の見本の鍵の project_id を持つ。
// ダミーは読み出したプロジェクトと同じ project_id の行だけを一覧に足すため、どのプロジェクトにも属さない行は一覧に出ない。
// k 件目の成功の結果が project_id を持てば、k 件目の見本の行と同じ値である（書き込みの応答と読み直した一覧で所属が食い違わない）。
// 反映先がアイテムの project_id のときは、ダミーは作るプロジェクトの行の見本と組になる成功の結果だけから、そのプロジェクトでまだ使っていない最初の結果を選ぶ。
// そのため、プロジェクト別の見本の鍵のどのプロジェクトにも、先頭の AFTER_ROWS 件の中に 1 行以上の見本が要る（無いと、そのプロジェクトへの作成がいつも 503 になる）。
// 診断にはプロジェクトの ID を載せず、鍵の位置を載せる
function checkCreatedProjects(
  write: OperationDef,
  shown: readonly unknown[],
  projects: ReadonlySet<string>,
  path: AfterPath,
  add: (problem: string) => void,
): void {
  const results = examplesOf(write).normal;
  const covered = new Set<string>();
  shown.slice(0, AFTER_ROWS).forEach((row, k) => {
    const project = projectOf(row);
    if (project === null || !projects.has(project)) {
      add(`読み出しの側の ${k + 1} 件目の見本の project_id が、プロジェクト別の見本の鍵のどれでもない`);
      return;
    }
    covered.add(project);
    const resultProject = resultItemFieldOf(results[k], PROJECT_FIELD);
    if (resultProject !== null && resultProject !== project) add(`${k + 1} 件目の書き込みの成功の結果の project_id が、読み出しの側の ${k + 1} 件目の見本の project_id と違う`);
  });
  if (path.side !== "item" || path.field !== PROJECT_FIELD) return;
  [...projects].forEach((project, n) => {
    if (!covered.has(project)) add(`プロジェクト別の見本の ${n + 1} 個目の鍵のプロジェクトに、作る行の見本が先頭の ${AFTER_ROWS} 件の中に無い`);
  });
}

const NO_BOUND = "—";

function cell(text: string): string {
  return text.replaceAll("|", "\\|");
}

// 定数・列挙・判別値の値を表に書く形。JSON の書き方にして、文字列は引用符で囲む（数の 1 は `1`、文字列の "1" は `"1"`）。
// 型の欄（typeText）と枝の欄（branchTag）が同じ形で書き、型の違う同じ見た目の値を取り違えさせない
function literalText(value: unknown): string {
  return `\`${JSON.stringify(value)}\``;
}

// 入力欄の 1 つの項目の JSON Schema の型を表の文にする。表に出せない形は投げる。
// where は診断に載せる場所（操作名と入力欄の位置）。入力欄の名前は秘密でありうるため載せない
function typeText(where: string, schema: JsonSchema): string {
  if ("const" in schema) return `定数 ${literalText(schema["const"])}`;
  if (Array.isArray(schema["enum"])) return `列挙（${schema["enum"].map(literalText).join("・")}）`;
  const anyOf = schema["anyOf"];
  if (Array.isArray(anyOf)) {
    // null は並びの最後に書き、同じ文になる選択肢は 1 つにまとめる
    const members = anyOf as JsonSchema[];
    const texts = members.filter((s) => s["type"] !== "null").map((s) => typeText(where, s));
    return [...new Set(texts), ...(texts.length < members.length ? ["null"] : [])].join(" か ");
  }
  switch (schema["type"]) {
    case "string":
      return typeof schema["format"] === "string" ? `文字列（${schema["format"]}）` : typeof schema["pattern"] === "string" ? "文字列（形の決まり）" : "文字列";
    case "integer":
      return "整数";
    case "number":
      return "数";
    case "boolean":
      return "真偽";
    case "array":
      return `配列（${typeText(where, (schema["items"] as JsonSchema | undefined) ?? {})}）`;
    case "object":
      return "オブジェクト";
  }
  throw new GenerateError(`${where}: 入力欄の型を表に出せない`);
}

function rangeText(min: unknown, max: unknown, unit: string): string | null {
  const lo = typeof min === "number" ? min : null;
  const hi = typeof max === "number" ? max : null;
  if (lo !== null && hi !== null) return `${lo}〜${hi}${unit}`;
  if (hi !== null) return `${hi}${unit}まで`;
  if (lo !== null) return `${lo}${unit}以上`;
  return null;
}

// 数の範囲。両端を含む範囲は rangeText と同じ文にし、端を含まない境界（exclusiveMinimum・exclusiveMaximum）は「より大きい」「未満」で書く
function numberRangeText(s: JsonSchema): string | null {
  const exLo = typeof s["exclusiveMinimum"] === "number" ? s["exclusiveMinimum"] : null;
  const exHi = typeof s["exclusiveMaximum"] === "number" ? s["exclusiveMaximum"] : null;
  if (exLo === null && exHi === null) return rangeText(s["minimum"], s["maximum"], "");
  const lo = exLo !== null ? `${exLo} より大きい` : typeof s["minimum"] === "number" ? `${s["minimum"]} 以上` : null;
  const hi = exHi !== null ? `${exHi} 未満` : typeof s["maximum"] === "number" ? `${s["maximum"]} 以下` : null;
  return [lo, hi].filter((t): t is string => t !== null).join("・");
}

function boundText(schema: JsonSchema): string {
  const anyOf = schema["anyOf"];
  const s = Array.isArray(anyOf) ? ((anyOf as JsonSchema[]).find((x) => x["type"] !== "null") ?? schema) : schema;
  return rangeText(s["minLength"], s["maxLength"], " 字") ?? rangeText(s["minItems"], s["maxItems"], " 件") ?? numberRangeText(s) ?? NO_BOUND;
}

// 判別つきの union の枝の、判別の鍵の値（z.literal は const、z.enum は enum に出る）
function branchTag(discriminator: string, prop: JsonSchema | undefined): string {
  const values = prop === undefined ? [] : "const" in prop ? [prop["const"]] : Array.isArray(prop["enum"]) ? prop["enum"] : [];
  return `\`${discriminator}\` = ${(values as unknown[]).map(literalText).join("・")}`;
}

// 入力欄を持つ操作ごとの、入力欄・型・必須・上限の Markdown の表（generated/input-fields.md）。判別つきの union は枝ごとに行を出す
export function buildInputFields(ops: readonly OperationDef[]): string {
  const out = ["# 入力欄の型と上限", "", "操作の定義の入力欄の形（`fields`）から `npm run generate` が作る生成物である。手で直さない。", ""];
  for (const op of ops) {
    if (op.fields === null) continue;
    let schema: JsonSchema;
    try {
      schema = toSchema(op.fields, "input");
    } catch {
      throw new GenerateError(`${op.name}: 入力欄の形を表に出せない`);
    }
    const discriminator = op.fields instanceof z.ZodDiscriminatedUnion ? String(op.fields.def.discriminator) : null;
    const branches = (Array.isArray(schema["oneOf"]) ? schema["oneOf"] : Array.isArray(schema["anyOf"]) ? schema["anyOf"] : [schema]) as JsonSchema[];
    out.push(`## \`${op.name}\``, "", "| 枝 | 入力欄 | 型 | 必須 | 上限 |", "| --- | --- | --- | --- | --- |");
    branches.forEach((branch, b) => {
      const props = (branch["properties"] ?? {}) as Record<string, JsonSchema>;
      const required = new Set((branch["required"] ?? []) as string[]);
      const tag = discriminator === null ? NO_BOUND : branchTag(discriminator, props[discriminator]);
      Object.entries(props).forEach(([name, prop], i) => {
        const where = `${op.name} の ${b + 1} 番目の枝の ${i + 1} 番目の入力欄`;
        out.push(`| ${cell(tag)} | \`${cell(name)}\` | ${cell(typeText(where, prop))} | ${required.has(name) ? "必須" : "任意"} | ${cell(boundText(prop))} |`);
      });
    });
    out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}
