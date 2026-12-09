import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { resolvedTargetsOf } from "../src/after-pool.ts";
import { idOf } from "../src/ids.ts";
import {
  AFTER_ROWS,
  afterDiscriminatorToken,
  afterSampleKey,
  defineOperation,
  discriminatorValuesOf,
  IDEMPOTENCY_TTL_SECONDS,
  isPending,
  itemFailure,
  itemReasonsOf,
  itemWith,
  keepsAccessReason,
  MAX_ITEMS,
  okItem,
  okList,
  OperationDefinitionError,
  type OperationInput,
  pendingShape,
  type ResultOf,
  type ResultShape,
  resultSchemaOf,
  type SameTarget,
  type Shape,
} from "../src/operation.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import type { ReasonDef } from "../src/reasons.ts";
import { utcDateTime } from "../src/values.ts";
import { sprintsGetInput } from "./fixtures/sprint-input.ts";

const UUID_V7 = "01935b4e-7c2a-7d10-8f3e-2b6f0c9a1d42";
const SPRINT_ID = `spr_${UUID_V7}`;

const sprint = z.strictObject({ sprint_id: idOf("spr"), created_at: utcDateTime });

const SPRINT = { sprint_id: SPRINT_ID, created_at: "2026-11-17T03:04:05.123Z" };

function passes(schema: z.ZodType, value: unknown): boolean {
  return schema.safeParse(value).success;
}

describe("defineOperation", () => {
  it("経路と既定の値を名前から作る", () => {
    const op = defineOperation(sprintsGetInput(sprint));
    expect(op.entity).toBe("sprints");
    expect(op.verb).toBe("get");
    expect(op.endpoint).toBe("user");
    expect(op.route).toBe("/v1/sprints/get");
    expect(op.humanOnly).toBe("never");
    expect(op.mcpRead).toBeNull();
    expect(op.ownerOnly).toBe(false);
    expect(op.allOrNothing).toBeNull();
    expect(op.idempotencyKey).toBe(false);
    expect(op.resultOnlyField).toBeNull();
    expect(op.onceOnly).toEqual([]);
    expect(op.reasons).toEqual([]);
    expect(op.auditKeys).toEqual([]);
    expect(op.order).toBeNull();
    expect(op.examples).toBeNull();
    expect(op.fields).toBeNull();
    expect(op.after).toEqual([]);
    expect(op.targetId).toBeNull();
    expect(op.rowId).toBeNull();
    expect(op.secretInput).toBe(false);
    expect(op.syncOutbound).toBe(false);
    expect(op.description_en).toBe("get sprints");
    expect(op.owner).toBe("#6");
  });

  it("項目の並びは決まった順", () => {
    expect(Object.keys(defineOperation(sprintsGetInput(sprint)))).toEqual([
      "name",
      "entity",
      "verb",
      "endpoint",
      "route",
      "features",
      "access",
      "humanOnly",
      "mcpRead",
      "delegationKind",
      "ownerOnly",
      "allOrNothing",
      "idempotencyKey",
      "sameTarget",
      "resultOnlyField",
      "onceOnly",
      "item",
      "result",
      "fields",
      "after",
      "targetId",
      "rowId",
      "secretInput",
      "syncOutbound",
      "reasons",
      "auditKeys",
      "order",
      "examples",
      "description_en",
      "owner",
    ]);
  });

  it("受け口 runner の経路は /v1/runner/…", () => {
    const op = defineOperation(sprintsGetInput(sprint, { name: "runner.events.create", endpoint: "runner", features: [], access: "write", delegationKind: null }));
    expect(op.route).toBe("/v1/runner/events/create");
    expect(op.entity).toBe("events");
    expect(op.verb).toBe("create");
  });

  it("全部か無かの上限は 1 から置ける", () => {
    const op = defineOperation(sprintsGetInput(sprint, { name: "projects.create", access: "write", delegationKind: "manage", allOrNothing: { maxItems: 1 } }));
    expect(op.allOrNothing).toEqual({ maxItems: 1 });
  });

  it("人だけの操作は読み出しの道具を持ち、委任の種類を持たない", () => {
    const op = defineOperation(sprintsGetInput(sprint, { name: "machines.create", access: "write", humanOnly: "always", mcpRead: "machines.list", delegationKind: null }));
    expect(op.mcpRead).toBe("machines.list");
    expect(op.delegationKind).toBeNull();
  });

  const ONCE_WRITE = { name: "delegations.create", access: "write", delegationKind: "manage", idempotencyKey: true } as const;

  it("1 回だけ返す値の場所は冪等の鍵を持つ操作が、null を受ける形の場所に置ける", () => {
    const issued = okItem(z.strictObject({ delegation_id: idOf("dlg"), token: z.string().nullable(), token_expires_at: z.string() }));
    const op = defineOperation(sprintsGetInput(sprint, { name: "delegations.create", access: "write", delegationKind: "manage", idempotencyKey: true, result: issued, onceOnly: ["item.token"] }));
    expect(op.onceOnly).toEqual(["item.token"]);
  });

  it("1 回だけ返す値の場所は、途中の包み（nullable・optional・default・prefault・readonly・catch・nonoptional）を外して下りる", () => {
    // item は封筒の検査でオブジェクトに限るので、包みはその下の場所に置く
    const inner = z.strictObject({ token: z.string().nullable() });
    const wrapped = [
      inner.nullable(),
      inner.optional(),
      inner.default({ token: null }),
      inner.prefault({ token: null }),
      inner.readonly(),
      inner.catch({ token: null }),
      inner.optional().nonoptional(),
    ];
    for (const issued of wrapped) {
      const result = okItem(z.strictObject({ delegation_id: idOf("dlg"), issued }));
      const op = defineOperation(sprintsGetInput(sprint, { ...ONCE_WRITE, result, onceOnly: ["item.issued.token"] }));
      expect(op.onceOnly).toEqual(["item.issued.token"]);
    }
  });

  it("1 回だけ返す値の場所が配列なら、配列そのものの形が null を受ける", () => {
    const nullableTokens = okItem(z.strictObject({ tokens: z.array(z.string()).nullable() }));
    expect(defineOperation(sprintsGetInput(sprint, { ...ONCE_WRITE, result: nullableTokens, onceOnly: ["item.tokens"] })).onceOnly).toEqual(["item.tokens"]);
    const elementsOnly = okItem(z.strictObject({ tokens: z.array(z.string().nullable()) }));
    expect(() => defineOperation(sprintsGetInput(sprint, { ...ONCE_WRITE, result: elementsOnly, onceOnly: ["item.tokens"] }))).toThrow(/null を受ける/);
  });

  it("1 回だけ返す値の場所の途中の配列は要素の形へ下りる", () => {
    const listed = okItem(z.strictObject({ keys: z.array(z.strictObject({ token: z.string().nullable() })) }));
    expect(defineOperation(sprintsGetInput(sprint, { ...ONCE_WRITE, result: listed, onceOnly: ["item.keys.token"] })).onceOnly).toEqual(["item.keys.token"]);
  });

  // 結果の照会を表す項目の名前（#158）。冪等キーを持つ操作だけが、アイテムにある項目を宣言できる
  const LOOKUP_ITEM = z.strictObject({ sprint_id: idOf("spr"), result_only: z.literal(true).optional() });

  it("結果の照会の項目の名前を宣言すると定義に載る", () => {
    const op = defineOperation(sprintsGetInput(sprint, { ...ONCE_WRITE, item: LOOKUP_ITEM, resultOnlyField: "result_only" }));
    expect(op.resultOnlyField).toBe("result_only");
  });

  it("アイテムの形が未定の行は、項目の名前がアイテムにあるかを照らさない", () => {
    const op = defineOperation(sprintsGetInput(sprint, { ...ONCE_WRITE, item: pendingShape("#6"), resultOnlyField: "result_only" }));
    expect(op.resultOnlyField).toBe("result_only");
  });

  it("冪等キーの無い操作が結果の照会の項目を宣言すると投げる", () => {
    expect(() => defineOperation(sprintsGetInput(sprint, { ...ONCE_WRITE, idempotencyKey: false, item: LOOKUP_ITEM, resultOnlyField: "result_only" }))).toThrow(
      /結果の照会の項目は冪等キーを持つ操作だけが持つ/,
    );
  });

  it("結果の照会の項目がアイテムの形に無いと投げ、診断に宣言の値を載せない", () => {
    const declare = () => defineOperation(sprintsGetInput(sprint, { ...ONCE_WRITE, item: LOOKUP_ITEM, resultOnlyField: "lookup_only" }));
    expect(declare).toThrow(OperationDefinitionError);
    expect(declare).toThrow(/結果の照会の項目がアイテムに無い/);
    expect(declare).not.toThrow(/lookup_only/);
  });

  const ONCE_RESULT = okItem(z.strictObject({ delegation_id: idOf("dlg"), token: z.string().nullable(), token_expires_at: z.string() }));

  it.each<[string, Partial<OperationInput<string, Shape, ResultShape>>]>([
    ["冪等の鍵の無い操作に 1 回だけ返す値", { ...ONCE_WRITE, idempotencyKey: false, result: ONCE_RESULT, onceOnly: ["item.token"] }],
    ["1 回だけ返す値の場所が結果に無い", { ...ONCE_WRITE, result: ONCE_RESULT, onceOnly: ["item.secret"] }],
    ["1 回だけ返す値の場所が null を受けない", { ...ONCE_WRITE, result: ONCE_RESULT, onceOnly: ["item.token_expires_at"] }],
    ["1 回だけ返す値の場所が重なる", { ...ONCE_WRITE, result: ONCE_RESULT, onceOnly: ["item.token", "item.token"] }],
    ["1 回だけ返す値の場所の形が違う", { ...ONCE_WRITE, result: ONCE_RESULT, onceOnly: ["item..token"] }],
    ["1 回だけ返す値の場所が ok", { ...ONCE_WRITE, result: ONCE_RESULT, onceOnly: ["ok"] }],
    ["読む操作に冪等の鍵", { idempotencyKey: true }],
    ["読む操作に全部か無か", { allOrNothing: { maxItems: 10 } }],
    ["全部か無かの上限が 0", { access: "write", allOrNothing: { maxItems: 0 } }],
    ["全部か無かの上限が 101", { access: "write", allOrNothing: { maxItems: MAX_ITEMS + 1 } }],
    ["人だけの操作に読み出しの道具が無い", { humanOnly: "always", delegationKind: null }],
    ["人だけでない操作に読み出しの道具", { mcpRead: "sprints.list" }],
    ["委任から呼べる操作に委任の種類が無い", { delegationKind: null }],
    ["人だけの操作に委任の種類", { humanOnly: "always", mcpRead: "sprints.list" }],
    ["受け口 user で機能が無い", { features: [] }],
    ["受け口 runner に機能", { name: "runner.events.create", endpoint: "runner", delegationKind: null }],
    ["受け口 runner に委任の種類", { name: "runner.events.create", endpoint: "runner", features: [] }],
    ["名前に大文字", { name: "Sprints.get" }],
    ["名前の区切りが 3 つ", { name: "sprints.lanes.get" }],
    ["受け口 runner の名前の頭が違う", { name: "machine.events.create", endpoint: "runner", features: [], delegationKind: null }],
    ["list でない操作に並び", { order: "created_at の古い順" }],
    ["共通の理由のコードを書く", { reasons: [{ code: "not_found", status: 404, when: "always" }] }],
    ["理由のコードの形が違う", { reasons: [{ code: "Bad-Code", status: 409, when: "always" }] }],
    ["操作ごとの理由の when が always でない", { reasons: [{ code: "sprint_closed", status: 409, when: "write" }] }],
    [
      "操作ごとの理由のコードが重なる",
      {
        reasons: [
          { code: "sprint_closed", status: 409, when: "always" },
          { code: "sprint_closed", status: 409, when: "always" },
        ],
      },
    ],
  ])("%s で投げる", (_why, over) => {
    expect(() => defineOperation(sprintsGetInput(sprint, over))).toThrow(OperationDefinitionError);
  });

  it("成功の結果に ok: true の封筒でない形を型で拒む", () => {
    // @ts-expect-error ok を持たない形は成功の結果にならない
    sprintsGetInput(sprint, { result: z.string() });
    // @ts-expect-error ok: false の封筒は成功の結果にならない
    sprintsGetInput(sprint, { result: z.strictObject({ ok: z.literal(false), item: sprint }) });
    // z.object と z.strictObject は型の上で見分けられないため、strict かは defineOperation が実行の時に照らす（下のテスト）
  });

  it("okItem は item にオブジェクトの形だけを型で受ける", () => {
    // @ts-expect-error item が文字列の封筒は作れない
    okItem(z.string());
    // @ts-expect-error item が配列の封筒は作れない
    okItem(z.array(sprint));
  });

  it("item がオブジェクトだけの和なら通す", () => {
    const other = z.strictObject({ kind: z.literal("other") });
    for (const item of [z.union([sprint, other]), z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("a") }), other])]) {
      expect(defineOperation(sprintsGetInput(sprint, { result: okItem(item) })).name).toBe("sprints.get");
    }
  });

  it.each<[string, z.ZodType]>([
    ["ok を持たない形", z.string()],
    ["ok を持たないオブジェクト", z.strictObject({ item: sprint })],
    ["ok が false", z.strictObject({ ok: z.literal(false), item: sprint })],
    ["ok が真偽値", z.strictObject({ ok: z.boolean(), item: sprint })],
    ["余分なキーを落とす z.object", z.object({ ok: z.literal(true), item: sprint })],
  ])("型を外して渡した成功の結果が %s なら投げる", (_why, result) => {
    expect(() => defineOperation(sprintsGetInput(sprint, { result: result as unknown as ResultShape }))).toThrow(OperationDefinitionError);
  });

  it.each<[string, string, z.ZodType]>([
    ["item を欠く", "sprints.get", z.strictObject({ ok: z.literal(true) })],
    ["item を省ける", "sprints.get", z.strictObject({ ok: z.literal(true), item: sprint.optional() })],
    ["reason を持つ", "sprints.get", z.strictObject({ ok: z.literal(true), item: sprint, reason: z.string() })],
    ["余分なキーを持つ", "sprints.get", z.strictObject({ ok: z.literal(true), item: sprint, note: z.string() })],
    ["item が文字列", "sprints.get", z.strictObject({ ok: z.literal(true), item: z.string() })],
    ["item が配列", "sprints.get", z.strictObject({ ok: z.literal(true), item: z.array(sprint) })],
    ["item が null を許す", "sprints.get", z.strictObject({ ok: z.literal(true), item: sprint.nullable() })],
    ["item の和がオブジェクトでない選択肢を持つ", "sprints.get", z.strictObject({ ok: z.literal(true), item: z.union([sprint, z.string()]) })],
    ["list でない操作が一覧の封筒", "sprints.get", okList(sprint)],
    ["list の操作が要素の封筒", "sprints.list", okItem(sprint)],
    ["一覧が next_cursor を欠く", "sprints.list", z.strictObject({ ok: z.literal(true), items: z.array(sprint) })],
    ["一覧の items が配列でない", "sprints.list", z.strictObject({ ok: z.literal(true), items: sprint, next_cursor: z.string().nullable() })],
    ["一覧の next_cursor が null を許さない", "sprints.list", z.strictObject({ ok: z.literal(true), items: z.array(sprint), next_cursor: z.string() })],
    [
      "一覧が status を持つ",
      "sprints.list",
      z.strictObject({ ok: z.literal(true), items: z.array(sprint), next_cursor: z.string().nullable(), status: z.number() }),
    ],
  ])("成功の結果の封筒が %s なら投げる", (_why, name, result) => {
    expect(() => defineOperation(sprintsGetInput(sprint, { name, result: result as unknown as ResultShape }))).toThrow(OperationDefinitionError);
  });

  it("受け口 user でない経路は決まったキーに値を足せ、失敗の要素のキーは置けない", () => {
    const runner = { name: "runner.answers.list", endpoint: "runner", features: [], delegationKind: null } as const;
    const added = z.strictObject({ ok: z.literal(true), items: z.array(sprint), next_cursor: z.string().nullable(), delivered_seqs: z.array(z.number()) });
    expect(defineOperation(sprintsGetInput(sprint, { ...runner, result: added as unknown as ResultShape })).route).toBe("/v1/runner/answers/list");
    const withReason = z.strictObject({ ok: z.literal(true), items: z.array(sprint), next_cursor: z.string().nullable(), reason: z.string() });
    expect(() => defineOperation(sprintsGetInput(sprint, { ...runner, result: withReason as unknown as ResultShape }))).toThrow(OperationDefinitionError);
    const noItems = z.strictObject({ ok: z.literal(true), delivered_seqs: z.array(z.number()) });
    expect(() => defineOperation(sprintsGetInput(sprint, { ...runner, result: noItems as unknown as ResultShape }))).toThrow(OperationDefinitionError);
  });
});

describe("同じ対象の決まり（sameTarget）", () => {
  const CANCEL = { name: "sprints.cancel", access: "write", delegationKind: "run", idempotencyKey: true } as const;
  const cancelItem = z.strictObject({ sprint_id: idOf("spr"), idempotency_key: z.string() });
  const versioned = z.strictObject({ sprint_id: idOf("spr"), version: z.number().int(), idempotency_key: z.string() });
  const pending = { item: pendingShape("#6"), result: pendingShape("#6") };

  // 決まりを省いた定義（sprintsGetInput は既定で "item" を置くため、ここで外す）
  function without(over: Partial<OperationInput<string, Shape, ResultShape>> = {}): OperationInput<string, Shape, ResultShape> {
    const { sameTarget: _omit, ...rest } = sprintsGetInput(sprint, over);
    return rest;
  }

  it("読む操作は省くと \"item\"", () => {
    expect(defineOperation(without()).sameTarget).toBe("item");
  });

  it("形の未定の操作は、読む操作でも書く操作でも省くと \"item\"", () => {
    expect(defineOperation(without({ ...pending })).sameTarget).toBe("item");
    expect(defineOperation(without({ ...CANCEL, ...pending })).sameTarget).toBe("item");
  });

  it("書く操作は書いた並びか \"item\" をそのまま持つ", () => {
    expect(defineOperation(sprintsGetInput(sprint, { ...CANCEL, item: versioned, sameTarget: ["sprint_id"] })).sameTarget).toEqual(["sprint_id"]);
    expect(defineOperation(sprintsGetInput(sprint, { ...CANCEL, item: cancelItem, sameTarget: "item" })).sameTarget).toBe("item");
  });

  it("アイテムの形が union なら、どの枝にもある項目を並べられる", () => {
    const a = z.strictObject({ kind: z.literal("a"), sprint_id: idOf("spr") });
    const b = z.strictObject({ kind: z.literal("b"), sprint_id: idOf("spr"), note: z.string() });
    for (const item of [z.union([a, b]), z.discriminatedUnion("kind", [a, b])]) {
      expect(defineOperation(sprintsGetInput(sprint, { ...CANCEL, item, sameTarget: ["sprint_id"] })).sameTarget).toEqual(["sprint_id"]);
    }
  });

  it("定義の項目の並びで idempotencyKey の次に置く", () => {
    const keys = Object.keys(defineOperation(sprintsGetInput(sprint)));
    expect(keys[keys.indexOf("idempotencyKey") + 1]).toBe("sameTarget");
  });

  const onlyA = z.union([z.strictObject({ kind: z.literal("a"), sprint_id: idOf("spr") }), z.strictObject({ kind: z.literal("b") })]);

  it.each<[string, OperationInput<string, Shape, ResultShape>, RegExp]>([
    ["形の決まった書く操作が決まりを持たない", without({ ...CANCEL, item: cancelItem }), /同じ対象の決まりを持たない/],
    ["並びが空", sprintsGetInput(sprint, { ...CANCEL, item: cancelItem, sameTarget: [] as unknown as SameTarget }), /並びが空/],
    ["並びに同じ名前が 2 回ある", sprintsGetInput(sprint, { ...CANCEL, item: cancelItem, sameTarget: ["sprint_id", "sprint_id"] }), /同じ名前/],
    ["並びの名前の形が違う", sprintsGetInput(sprint, { ...CANCEL, item: cancelItem, sameTarget: ["Sprint-Id"] }), /名前の形/],
    ["並びが冪等キーを含む", sprintsGetInput(sprint, { ...CANCEL, item: cancelItem, sameTarget: ["sprint_id", "idempotency_key"] }), /冪等キー/],
    ["並びの名前がアイテムの形に無い", sprintsGetInput(sprint, { ...CANCEL, item: cancelItem, sameTarget: ["team_id"] }), /アイテムの形に無い/],
    ["並びの名前が union のどれかの枝に無い", sprintsGetInput(sprint, { ...CANCEL, item: onlyA, sameTarget: ["sprint_id"] }), /アイテムの形に無い/],
    ["読む操作が並びを持つ", sprintsGetInput(sprint, { sameTarget: ["sprint_id"] }), /読む操作/],
    ["アイテムが version を持つのに \"item\"", sprintsGetInput(sprint, { ...CANCEL, item: versioned, sameTarget: "item" }), /version/],
    ["union のどれかの枝が version を持つのに \"item\"", sprintsGetInput(sprint, { ...CANCEL, item: z.union([cancelItem, versioned]), sameTarget: "item" }), /version/],
    ["形の未定の操作が並びを持つ", sprintsGetInput(sprint, { ...CANCEL, ...pending, sameTarget: ["sprint_id"] }), /形の未定/],
    [
      "アイテムの形の枝にオブジェクトでないものがある",
      sprintsGetInput(sprint, { ...CANCEL, item: z.union([cancelItem, z.string()]), sameTarget: ["sprint_id"] }),
      /オブジェクト/,
    ],
  ])("%s なら投げる", (_why, def, message) => {
    expect(() => defineOperation(def)).toThrow(OperationDefinitionError);
    expect(() => defineOperation(def)).toThrow(message);
  });

  it("違反の診断に並びの項目の名前を載せない", () => {
    const secretish = "pasted_value_x9";
    for (const sameTarget of [[secretish, secretish], [secretish]] as const) {
      try {
        defineOperation(sprintsGetInput(sprint, { ...CANCEL, item: cancelItem, sameTarget }));
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(OperationDefinitionError);
        expect((e as Error).message).not.toContain(secretish);
      }
    }
  });
});

describe("外へ働きかける操作の印（syncOutbound）", () => {
  const WRITE = { name: "sprints.cancel", access: "write", delegationKind: "run", idempotencyKey: true, item: z.strictObject({ sprint_id: idOf("spr"), idempotency_key: z.string() }) } as const;
  const pending = { item: pendingShape("#6"), result: pendingShape("#6") };

  it("省くと偽", () => {
    expect(defineOperation(sprintsGetInput(sprint)).syncOutbound).toBe(false);
    expect(defineOperation(sprintsGetInput(sprint, WRITE)).syncOutbound).toBe(false);
  });

  it("書く操作と、アイテムの形がまだ決まっていない書く操作は真を持てる", () => {
    expect(defineOperation(sprintsGetInput(sprint, { ...WRITE, syncOutbound: true })).syncOutbound).toBe(true);
    expect(defineOperation(sprintsGetInput(sprint, { ...WRITE, ...pending, syncOutbound: true })).syncOutbound).toBe(true);
  });

  it("読む操作が真を持つ定義は投げ、診断は操作の名前と理由だけ", () => {
    expect(() => defineOperation(sprintsGetInput(sprint, { syncOutbound: true }))).toThrow(OperationDefinitionError);
    expect(() => defineOperation(sprintsGetInput(sprint, { syncOutbound: true }))).toThrow("sprints.get: 読む操作は外へ働きかける印を持たない");
    expect(() => defineOperation(sprintsGetInput(sprint, { ...pending, syncOutbound: true }))).toThrow(OperationDefinitionError);
  });

  it("操作の表で印を持つのは、要求の中で外へ働きかける logins.delete と notification_targets.test だけ", () => {
    expect(OPERATIONS.filter((op) => op.syncOutbound).map((op) => op.name).sort()).toEqual(["logins.delete", "notification_targets.test"]);
  });

  it("定義の項目の並びで secretInput の次に置く", () => {
    const keys = Object.keys(defineOperation(sprintsGetInput(sprint)));
    expect(keys[keys.indexOf("secretInput") + 1]).toBe("syncOutbound");
  });
});

describe("pendingShape", () => {
  it("形の未定と受け持つ子を持ち、どの値も通さない", () => {
    const shape = pendingShape("#4");
    expect(isPending(shape)).toBe(true);
    expect(shape.owner).toBe("#4");
    for (const value of [null, undefined, 0, "", {}, [], { ok: true }]) expect(passes(shape.schema, value)).toBe(false);
  });

  it("zod の形は形の未定でない", () => {
    expect(isPending(z.string())).toBe(false);
    expect(isPending(okItem(sprint))).toBe(false);
  });
});

describe("okItem・okList", () => {
  it("成功の封筒を通す", () => {
    expect(passes(okItem(sprint), { ok: true, item: SPRINT })).toBe(true);
    expect(passes(okList(sprint), { ok: true, items: [SPRINT], next_cursor: null })).toBe(true);
    expect(passes(okList(sprint), { ok: true, items: [], next_cursor: "c1" })).toBe(true);
  });

  it("封筒の余分なキーを拒む", () => {
    expect(passes(okItem(sprint), { ok: true, item: SPRINT, reason: "not_found" })).toBe(false);
    expect(passes(okList(sprint), { ok: true, items: [SPRINT], next_cursor: null, reason: "not_found" })).toBe(false);
  });

  it("一覧は next_cursor を必ず持つ", () => {
    expect(passes(okList(sprint), { ok: true, items: [SPRINT] })).toBe(false);
  });
});

describe("itemFailure", () => {
  const reasons = [
    { code: "not_found", status: 404, when: "always" },
    { code: "version_mismatch", status: 409, when: "write" },
    { code: "sprint_closed", status: 409, when: "always" },
  ] as const satisfies readonly ReasonDef[];

  it("理由ごとの失敗を通し、位置を足せる", () => {
    const schema = itemFailure(reasons);
    expect(passes(schema, { ok: false, status: 404, reason: "not_found" })).toBe(true);
    expect(passes(schema, { ok: false, status: 409, reason: "version_mismatch" })).toBe(true);
    expect(passes(schema, { ok: false, status: 409, reason: "sprint_closed", fields: ["/0/title"] })).toBe(true);
  });

  it("理由が 1 つでも組める", () => {
    const schema = itemFailure([{ code: "not_found", status: 404, when: "always" }]);
    expect(passes(schema, { ok: false, status: 404, reason: "not_found" })).toBe(true);
    expect(passes(schema, { ok: false, status: 409, reason: "not_found" })).toBe(false);
  });

  it.each([
    { ok: false, status: 409, reason: "not_found" },
    { ok: false, status: 404, reason: "gone" },
    { ok: true, status: 404, reason: "not_found" },
    { ok: false, reason: "not_found" },
    { ok: false, status: 404, reason: "not_found", item: SPRINT },
  ])("理由と状態の組み替え・無い理由を拒む（%j）", (value) => {
    expect(passes(itemFailure(reasons), value)).toBe(false);
  });
});

describe("itemReasonsOf", () => {
  it("読む操作は always の 3 つと操作ごとの理由", () => {
    const op = defineOperation(sprintsGetInput(sprint, { reasons: [{ code: "sprint_closed", status: 409, when: "always" }] }));
    expect(itemReasonsOf(op).map((r) => r.code)).toEqual(["item_invalid", "not_found", "role_insufficient", "sprint_closed"]);
  });

  it("操作の印に当たる共通の理由を合わせる", () => {
    const op = defineOperation(
      sprintsGetInput(sprint, {
        name: "projects.create",
        access: "write",
        humanOnly: "per_item",
        mcpRead: "projects.list",
        delegationKind: "manage",
        idempotencyKey: true,
        allOrNothing: { maxItems: 20 },
      }),
    );
    expect(itemReasonsOf(op).map((r) => r.code)).toEqual([
      "item_invalid",
      "not_found",
      "role_insufficient",
      "human_only",
      "version_mismatch",
      "state_mismatch",
      "idempotency_key_reused",
      "in_progress",
      "not_applied",
    ]);
  });
});

describe("resultSchemaOf", () => {
  const op = defineOperation({
    name: "sprints.cancel",
    features: ["F9"],
    access: "write",
    delegationKind: "run",
    item: z.strictObject({ sprint_id: idOf("spr") }),
    result: okItem(sprint),
    sameTarget: ["sprint_id"],
    reasons: [{ code: "sprint_closed", status: 409, when: "always" }],
    owner: "#6",
  });
  const schema = resultSchemaOf(op);

  it("成功の結果と各理由の失敗をどちらも通す", () => {
    expect(passes(schema, { ok: true, item: SPRINT })).toBe(true);
    for (const r of itemReasonsOf(op)) expect(passes(schema, { ok: false, status: r.status, reason: r.code })).toBe(true);
  });

  it.each([
    { ok: false, status: 409, reason: "not_found" },
    { ok: false, status: 409, reason: "idempotency_key_reused" },
    { ok: false, status: 404, reason: "gone" },
    { ok: true, item: SPRINT, reason: "not_found" },
    { ok: true, item: { sprint_id: SPRINT_ID } },
    { ok: true },
  ])("拒む（%j）", (value) => {
    expect(passes(schema, value)).toBe(false);
  });

  it("一覧の封筒でも ok: true に理由を持つ値を拒む", () => {
    const list = resultSchemaOf(defineOperation(sprintsGetInput(sprint, { name: "sprints.list", result: okList(sprint) })));
    expect(passes(list, { ok: true, items: [SPRINT], next_cursor: null })).toBe(true);
    expect(passes(list, { ok: true, items: [SPRINT], next_cursor: null, reason: "not_found" })).toBe(false);
  });

  it("結果の形が未定なら投げる", () => {
    const pending = defineOperation(sprintsGetInput(sprint, { result: pendingShape("#6") }));
    expect(() => resultSchemaOf(pending)).toThrow(OperationDefinitionError);
  });

  it("ResultOf の成功の側は okItem に渡した要素の型で、形の未定が和に入らない", () => {
    type Result = ResultOf<typeof op>;
    expectTypeOf<Extract<Result, { ok: true }>>().toEqualTypeOf<{ ok: true; item: z.infer<typeof sprint> }>();
    // ReasonsOf が要素を ReasonDef に広げる意図した妥協を固定する。リテラルに絞るときはこの行を直す
    expectTypeOf<Extract<Result, { ok: false }>["reason"]>().toEqualTypeOf<string>();
    expectTypeOf<Extract<Result, { kind: "pending" }>>().toBeNever();
  });
});

describe("操作の規約の値", () => {
  it("要素の上限と冪等の鍵の期限", () => {
    expect(MAX_ITEMS).toBe(100);
    expect(IDEMPOTENCY_TTL_SECONDS).toBe(86400);
  });
});

// 入力欄の形・書いた後の反映先・見本の種類（#28 の詳細設計の「操作の形」）
const ANSWER_FIELDS = z.discriminatedUnion("answer", [
  z.strictObject({ answer: z.literal("approved") }),
  z.strictObject({ answer: z.literal("request_changes"), reason: z.string().min(1).max(2000) }),
]);
const APPROVAL_ID = `apr_${UUID_V7}`;
const answerExtra = { approval_id: idOf("apr"), version: z.int().min(1) };

function answerOp(over: Partial<OperationInput<string, Shape, ResultShape>> = {}): OperationInput<string, Shape, ResultShape> {
  return {
    name: "approvals.answer",
    features: ["F11"],
    access: "write",
    delegationKind: "run",
    fields: ANSWER_FIELDS,
    item: itemWith(ANSWER_FIELDS, answerExtra),
    result: okItem(z.strictObject({ approval_id: idOf("apr"), version: z.int().min(1) })),
    after: [{ read: "approvals.get", target: "item.approval_id", discriminator: "answer" }],
    sameTarget: ["approval_id"],
    owner: "#28",
    ...over,
  };
}

describe("itemWith", () => {
  it("判別つきの union の枝ごとに足した項目を持ち、理由の無い差し戻しと知らない項目を拒む", () => {
    const item = itemWith(ANSWER_FIELDS, answerExtra);
    expect(passes(item, { answer: "approved", approval_id: APPROVAL_ID, version: 1 })).toBe(true);
    expect(passes(item, { answer: "request_changes", reason: "直す", approval_id: APPROVAL_ID, version: 1 })).toBe(true);
    expect(passes(item, { answer: "request_changes", approval_id: APPROVAL_ID, version: 1 })).toBe(false);
    expect(passes(item, { answer: "approved", reason: "x", approval_id: APPROVAL_ID, version: 1 })).toBe(false);
    expect(passes(item, { answer: "approved", version: 1 })).toBe(false);
    expect(item).toBeInstanceOf(z.ZodDiscriminatedUnion);
  });

  it("オブジェクトの入力欄に足し、足す項目が空でも strict", () => {
    const fields = z.strictObject({ title: z.string().min(1) });
    const item = itemWith(fields, {});
    expect(passes(item, { title: "a" })).toBe(true);
    expect(passes(item, { title: "a", other: 1 })).toBe(false);
    expectTypeOf<z.infer<typeof item>>().toEqualTypeOf<{ title: string }>();
  });

  it("足す項目の鍵が入力欄と重なると投げる", () => {
    expect(() => itemWith(ANSWER_FIELDS, { answer: z.string() })).toThrow(OperationDefinitionError);
    expect(() => itemWith(z.strictObject({ title: z.string() }), { title: z.string() })).toThrow(/重なる/);
  });
});

describe("defineOperation の入力欄と書いた後の反映先", () => {
  it("入力欄と反映先を持つ定義を返す", () => {
    const op = defineOperation(answerOp());
    expect(op.fields).toBe(ANSWER_FIELDS);
    expect(op.after).toEqual([{ read: "approvals.get", target: "item.approval_id", discriminator: "answer" }]);
    expect(AFTER_ROWS).toBe(5);
  });

  it("判別の鍵の値を z.literal と z.enum から枝の順にすべて列挙する", () => {
    const fields = z.discriminatedUnion("answer", [
      z.strictObject({ answer: z.literal("approved") }),
      z.strictObject({ answer: z.enum(["request_changes", "rejected"]), reason: z.string().min(1) }),
    ]);
    expect(() => defineOperation(answerOp({ fields, item: itemWith(fields, answerExtra) }))).not.toThrow();
    expect(discriminatorValuesOf(fields)).toEqual(["approved", "request_changes", "rejected"]);
    expect(discriminatorValuesOf(z.strictObject({ answer: z.string() }))).toEqual([]);
  });

  it("数の判別値と「.」を含む判別値の反映先を受け付け、見本の名前を判別値の型と値ごとに分ける", () => {
    const numeric = z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal(1) }), z.strictObject({ answer: z.literal(0.5), reason: z.string().min(1) })]);
    const op = defineOperation(answerOp({ fields: numeric, item: itemWith(numeric, answerExtra) }));
    expect(discriminatorValuesOf(op.fields)).toEqual([1, 0.5]);
    expect(discriminatorValuesOf(op.fields).map((v) => afterSampleKey(op.name, v))).toEqual(["approvals.answer.~n1", "approvals.answer.~n0%2E5"]);
    // 数の 1 と文字列の "1" は別の枝のため、別の見本の名前を引く
    const mixed = z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal(1) }), z.strictObject({ answer: z.literal("1"), reason: z.string().min(1) })]);
    const mixedOp = defineOperation(answerOp({ fields: mixed, item: itemWith(mixed, answerExtra) }));
    expect(discriminatorValuesOf(mixedOp.fields).map((v) => afterSampleKey(mixedOp.name, v))).toEqual(["approvals.answer.~n1", "approvals.answer.1"]);
    // 「.」を含む判別値は、名前の区切りと分けるため %2E に替える
    const dotted = z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal("manual.review") }), z.strictObject({ answer: z.literal("ops@corp.test") })]);
    const dottedOp = defineOperation(answerOp({ fields: dotted, item: itemWith(dotted, answerExtra) }));
    const keys = discriminatorValuesOf(dottedOp.fields).map((v) => afterSampleKey(dottedOp.name, v));
    expect(keys).toEqual(["approvals.answer.manual%2Ereview", "approvals.answer.ops%40corp%2Etest"]);
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { after: Object.fromEntries(keys.map((k) => [k, []])) } }))).not.toThrow();
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { after: { "approvals.answer.~n1": [], "approvals.answer.~n0%2E5": [] } } }))).not.toThrow();
  });

  it("ダミーは数の 1 と文字列の \"1\" の書き込みに、それぞれの判別値の見本を選ぶ", () => {
    const mixed = z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal(1) }), z.strictObject({ answer: z.literal("1"), reason: z.string().min(1) })]);
    const op = defineOperation(answerOp({ fields: mixed, item: itemWith(mixed, answerExtra) }));
    const numberSample = [{ item: { approval_id: APPROVAL_ID, state: "number" } }];
    const stringSample = [{ item: { approval_id: APPROVAL_ID, state: "string" } }];
    const readOf = () => ({ list: false, rowField: null, after: { "approvals.answer.~n1": numberSample, "approvals.answer.1": stringSample }, byProject: null });
    expect(resolvedTargetsOf(op, { answer: 1 }, readOf).map((t) => t.sample)).toEqual([numberSample]);
    expect(resolvedTargetsOf(op, { answer: "1" }, readOf).map((t) => t.sample)).toEqual([stringSample]);
  });

  it("判別値の見本の名前の形は、型と値が違えばいつも違う", () => {
    const values = ["1", 1, true, "true", false, null, "null", "", "~n1", "a.b", "a%2Eb", "é"] as const;
    const tokens = values.map((v) => afterDiscriminatorToken(v));
    expect(new Set(tokens).size).toBe(values.length);
    for (const t of tokens) expect(t).not.toContain(".");
  });

  it("結果の項目を反映先に指せる", () => {
    expect(() => defineOperation(answerOp({ after: [{ read: "approvals.get", target: "result.item.approval_id" }] }))).not.toThrow();
  });

  it.each([
    ["refinement を持つ入力欄", { fields: z.strictObject({ n: z.int().refine((v) => v > 0) }), item: z.strictObject({ n: z.int() }), after: [] }, /refinement/],
    ["入れ子の refinement", { fields: z.strictObject({ a: z.array(z.string().superRefine(() => {})) }), item: z.strictObject({ a: z.array(z.string()) }), after: [] }, /refinement/],
    ["オブジェクトでも判別つきの union でもない入力欄", { fields: z.string(), after: [] }, /入力欄の形/],
    // z.object は余分なキーを通すが、itemWith の組むアイテムは strictObject で拒むため、入力欄の検査と API の合否が食い違う
    ["strict でない z.object の入力欄", { fields: z.object({ title: z.string() }), item: z.strictObject({ title: z.string() }), after: [] }, /入力欄の形/],
    [
      "strict でない枝を持つ判別つきの union の入力欄",
      { fields: z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal("approved") }), z.object({ answer: z.literal("rejected") })]), after: [] },
      /入力欄の形/,
    ],
    ["アイテムにも結果にも無い項目を指す反映先", { after: [{ read: "approvals.get", target: "item.no_such" }] }, /項目（after\.target）が無い/],
    ["item・result.item でない反映先", { after: [{ read: "approvals.get", target: "approval_id" }] }, /項目（after\.target）は item/],
    // ダミーは反映先の項目の文字列の値を対象の ID にするため、数や省ける項目は対象の ID に使えない
    ["数の項目を指す反映先", { after: [{ read: "approvals.get", target: "item.version" }] }, /必ずある文字列でない/],
    ["結果の数の項目を指す反映先", { after: [{ read: "approvals.get", target: "result.item.version" }] }, /必ずある文字列でない/],
    [
      "一部の枝で省ける項目を指す反映先",
      { item: itemWith(ANSWER_FIELDS, { approval_id: idOf("apr").optional(), version: z.int().min(1) }), after: [{ read: "approvals.get", target: "item.approval_id" }] },
      /必ずある文字列でない/,
    ],
    ["判別の鍵でない判別値", { after: [{ read: "approvals.get", target: "item.approval_id", discriminator: "reason" }] }, /判別/],
    ["入力欄がオブジェクトのときの判別値", { fields: z.strictObject({ reason: z.string() }), item: itemWith(z.strictObject({ reason: z.string() }), answerExtra) }, /判別/],
    ["読み出しの名前の形が違う反映先", { after: [{ read: "approvals", target: "item.approval_id" }] }, /読み出し/],
    // bigint と undefined の判別値は JSON Schema に出せず、生成が止まるか判別値の列挙から黙って外れる
    ...(() => {
      const big = z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal(1n) }), z.strictObject({ answer: z.literal("1") })]);
      const undef = z.discriminatedUnion("answer", [z.strictObject({ answer: z.literal(undefined) }), z.strictObject({ answer: z.literal("1") })]);
      return [
        ["bigint の判別値", { fields: big, item: itemWith(big, answerExtra), after: [] }, /JSON で表せる/],
        ["undefined の判別値", { fields: undef, item: itemWith(undef, answerExtra), after: [] }, /JSON で表せる/],
      ] as const;
    })(),
  ] as const)("%s で投げる", (_label, over, why) => {
    expect(() => defineOperation(answerOp(over as never))).toThrow(why);
  });

  it("対象自身の ID の項目は、一覧でない読む操作が、アイテムと結果の item の両方にある項目だけを示せる", () => {
    const withProject = {
      item: z.strictObject({ project_id: idOf("prj"), sprint_id: idOf("spr") }),
      result: okItem(z.strictObject({ project_id: idOf("prj"), ...sprint.shape })),
    };
    expect(defineOperation(sprintsGetInput(sprint, { ...withProject, targetId: "sprint_id" })).targetId).toBe("sprint_id");
    expect(() => defineOperation(sprintsGetInput(sprint, { targetId: "no_such_id" }))).toThrow(/対象自身の ID の項目がアイテムに無い/);
    expect(() => defineOperation(sprintsGetInput(sprint, { item: withProject.item, targetId: "project_id" }))).toThrow(/対象自身の ID の項目が結果の item に無い/);
    expect(() => defineOperation(sprintsGetInput(sprint, { name: "sprints.list", result: okList(sprint), targetId: "sprint_id" }))).toThrow(/一覧でない読む操作/);
    expect(() => defineOperation(answerOp({ targetId: "approval_id" }))).toThrow(/一覧でない読む操作/);
  });

  it("反映先の欄の値を、定義の誤りの診断に載せない", () => {
    const pasted = "https://api.acme.example.com/v1";
    for (const after of [
      [{ read: pasted, target: "item.approval_id" }],
      [{ read: "approvals.get", target: pasted }],
      [{ read: "approvals.get", target: `item.${"x".repeat(3)}_${"secret"}` }],
      [{ read: "approvals.get", target: "item.approval_id", discriminator: pasted }],
      [{ read: "approvals.get", target: "item.approval_id", appendedRef: pasted }],
    ]) {
      let message = "";
      try {
        defineOperation(answerOp({ after } as never));
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/書いた後の反映先の 1 個目/);
      expect(message).not.toContain(pasted);
      expect(message).not.toContain("xxx_secret");
    }
  });

  it("一覧の行自身の ID の項目は、一覧の操作が行の形にある項目だけを示せる", () => {
    const listOf = (over: Record<string, unknown>) => sprintsGetInput(sprint, { name: "sprints.list", result: okList(sprint), ...over });
    expect(defineOperation(listOf({ rowId: "sprint_id" })).rowId).toBe("sprint_id");
    expect(() => defineOperation(listOf({ rowId: "no_such_id" }))).toThrow(/rowId）が行の形に無い/);
    expect(() => defineOperation(sprintsGetInput(sprint, { rowId: "sprint_id" }))).toThrow(/一覧の操作だけ/);
  });

  it("読む操作は反映先を持たない", () => {
    expect(() => defineOperation(sprintsGetInput(sprint, { after: [{ read: "sprints.list", target: "item.sprint_id" }] }))).toThrow(/読む操作は書いた後の反映先/);
  });

  it("拒む見本は、対象の ID をアイテムから取る反映先を持つ書き込みだけが、その操作のアイテムの失敗の理由で持つ", () => {
    const refusals = { [APPROVAL_ID]: "version_mismatch" };
    expect(() => defineOperation(answerOp({ examples: { refusals } }))).not.toThrow();
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { refusals } }))).toThrow(/拒む見本は書き込みの操作だけ/);
    expect(() => defineOperation(answerOp({ after: [], examples: { refusals } }))).toThrow(/対象の ID をアイテムから取る反映先/);
    expect(() => defineOperation(answerOp({ examples: { refusals: { [APPROVAL_ID]: "no_such_reason" } } }))).toThrow(/拒む見本の理由.*1 個目/);
  });

  it("役割別の見本は持ち主とメンバーの両方を持ち、プロジェクト別の見本は一覧だけ、書いた後の見本は読む操作だけが持つ", () => {
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { byRole: { owner: [], member: [] } } }))).not.toThrow();
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { byRole: { owner: [] } as never } }))).toThrow(/役割別の見本/);
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { byProject: {} } }))).toThrow(/プロジェクト別の見本/);
    expect(() => defineOperation(answerOp({ examples: { after: {} } }))).toThrow(/書いた後の見本/);
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { after: { "approvals.answer.approved": [] } } }))).not.toThrow();
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { after: { "Approvals answer": [] } } }))).toThrow(/書いた後の見本の名前/);
    // 数や真偽値の判別値（z.literal(1)・z.literal(true)）は afterDiscriminatorToken の形（~n1・~btrue）で名前に使う。文字列の判別値は数字で始まってもよい
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { after: { "fixture_boards.flag.~n1": [], "fixture_boards.flag.~btrue": [], "fixture_boards.flag.1": [] } } }))).not.toThrow();
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { after: { "fixture_boards.flag.%2e": [] } } }))).toThrow(/書いた後の見本の名前/);
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { after: { "fixture_boards.1.flag": [] } } }))).toThrow(/書いた後の見本の名前/);
    // 診断には見本の名前の値でなく位置を載せる
    const secret = "ops@corp.test";
    expect(() => defineOperation(sprintsGetInput(sprint, { examples: { after: { "approvals.answer.approved": [], [secret]: [] } } }))).toThrow(/2 個目/);
    let message = "";
    try {
      defineOperation(sprintsGetInput(sprint, { examples: { after: { [secret]: [] } } }));
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain("書いた後の見本の名前");
    expect(message).not.toContain(secret);
  });
});

describe("keepsAccessReason", () => {
  const op = defineOperation(
    answerOp({
      reasons: [
        { code: "monthly_cap_reached", status: 403, when: "always", keepsAccess: true },
        { code: "fixture_forbidden", status: 403, when: "always" },
      ],
    }),
  );

  it("印のある理由で真", () => {
    expect(keepsAccessReason(op, "role_insufficient")).toBe(true);
    expect(keepsAccessReason(op, "monthly_cap_reached")).toBe(true);
  });

  it("操作が持たない理由・not_found・印の無い 403 で偽", () => {
    expect(keepsAccessReason(op, "place_not_allowed")).toBe(false);
    expect(keepsAccessReason(op, "not_found")).toBe(false);
    expect(keepsAccessReason(op, "fixture_forbidden")).toBe(false);
  });
});
