import { describe, expect, it } from "vitest";
import { z } from "zod";
import { idOf } from "../src/ids.ts";
import {
  defineOperation,
  okItem,
  okList,
  OperationDefinitionError,
  type OperationInput,
  type ResultShape,
  type Shape,
} from "../src/operation.ts";

// defineOperation の組み立ての今の振る舞いを固定する。既定の値を埋めた中間の値を作り、各検査がその必要な項目だけを受ける形へ
// 揃える前後で変えないためのテスト。
// - 検査の順（違反が重なったときにどの診断が先に出るか）
// - 省いた項目の既定の値を、検査が既定の値として読むこと（undefined を渡しても省いたのと同じ）
// - 明示した値が定義へそのまま渡ること・入力に無い項目を定義へ足さないこと・入力の値を書き換えないこと

type Input = OperationInput<string, Shape, ResultShape>;

const report = z.strictObject({ report_id: idOf("msg") });

function read(over: Partial<Input> = {}): Input {
  return {
    name: "reports.get",
    features: ["F8"],
    access: "read",
    delegationKind: "read",
    item: z.strictObject({ report_id: idOf("msg") }),
    result: okItem(report),
    sameTarget: "item",
    owner: "#6",
    ...over,
  };
}

function write(over: Partial<Input> = {}): Input {
  return read({
    name: "reports.create",
    access: "write",
    delegationKind: "manage",
    ...over,
  });
}

// 投げた診断の文。投げなければ null
function diagnosis(def: Input): string | null {
  try {
    defineOperation(def);
    return null;
  } catch (e) {
    expect(e).toBeInstanceOf(OperationDefinitionError);
    return (e as Error).message;
  }
}

describe("defineOperation の検査の順", () => {
  // 読む操作の reports.get に、検査ごとの違反を 1 つずつ置く。前の段の違反を外すと、次の段の診断が出る。
  // examples は見本の種類（byProject）と拒む見本（refusals）の 2 段で使うため、段ごとに組み直す
  const stages: readonly [string, (stage: number) => Partial<Input>, string][] =
    [
      [
        "名前の形",
        () => ({ name: "Reports" }),
        "操作の名前の形が受け口 user に合わない: Reports",
      ],
      [
        "印",
        () => ({ features: [] }),
        "reports.get: 受け口 user の操作は機能を 1 つ以上持つ",
      ],
      [
        "理由",
        () => ({ reasons: [{ code: "Bad", status: 409, when: "always", ground: "corruption" }] }),
        "reports.get: 理由のコードの形が違う: Bad",
      ],
      [
        "成功の結果",
        () => ({ result: z.strictObject({ ok: z.literal(true) }) as never }),
        "reports.get: 成功の結果の封筒は item を必ず持つ",
      ],
      [
        "1 回だけ返す値",
        () => ({ onceOnly: ["item.report_id"] }),
        "reports.get: 1 回だけ返す値の場所は冪等の鍵を持つ操作だけが持つ",
      ],
      [
        "結果の照会の項目",
        () => ({ resultOnlyField: "report_id" }),
        "reports.get: 結果の照会の項目は冪等キーを持つ操作だけが持つ",
      ],
      [
        "入力欄",
        () => ({ fields: z.object({ a: z.string() }) as never }),
        "reports.get: 入力欄の形は strictObject か、strictObject だけの判別つきの union で書く",
      ],
      [
        "書いた後の反映先",
        () => ({ after: [{ read: "reports.list", target: "item.report_id" }] }),
        "reports.get: 読む操作は書いた後の反映先を持たない",
      ],
      [
        "対象自身の ID",
        () => ({ targetId: "Bad" }),
        "reports.get: 対象自身の ID の項目の名前の形が違う",
      ],
      [
        "見本の種類",
        () => ({ examples: { byProject: {}, refusals: { x: "y" } } }),
        "reports.get: プロジェクト別の見本は一覧の操作だけが持つ",
      ],
      [
        "同じ対象の決まり",
        () => ({ sameTarget: ["report_id"] }),
        'reports.get: 読む操作は同じ対象の決まりに項目の並びを持たない（"item" だけ）',
      ],
      [
        "一覧の行自身の ID",
        () => ({ rowId: "report_id" }),
        "reports.get: 一覧の行自身の ID の項目（rowId）は、一覧の操作だけが持つ",
      ],
      [
        "拒む見本",
        () => ({ examples: { refusals: { x: "y" } } }),
        "reports.get: 拒む見本は書き込みの操作だけが持つ",
      ],
    ];

  // stage 段目より後ろの違反をすべて置いた定義（後ろの段の値で前の段の値を上書きしないよう、前から順に重ねる）
  function from(stage: number): Input {
    let over: Partial<Input> = {};
    for (let i = stages.length - 1; i >= stage; i--)
      over = { ...over, ...(stages[i]?.[1](stage) ?? {}) };
    return read(over);
  }

  it.each(
    stages.map(([label, , message], index) => [label, index, message] as const),
  )("%s の違反が、後ろの段の違反より先に出る", (_label, index, message) => {
    expect(diagnosis(from(index))).toBe(message);
  });

  it("違反が 1 つも無ければ投げない", () => {
    expect(diagnosis(read())).toBeNull();
  });

  it("理由の検査は、成功の結果より先に、理由の並びの前から照らす", () => {
    const reasons = [
      { code: "dup", status: 409, when: "always", ground: "corruption" },
      { code: "not_found", status: 404, when: "always", ground: "visibility" },
      { code: "dup", status: 409, when: "always", ground: "corruption" },
    ] as const;
    expect(diagnosis(write({ reasons }))).toBe(
      "reports.create: 共通の理由のコードを書いている: not_found",
    );
  });

  it("1 回だけ返す値の検査は、結果の照会の項目の検査より先", () => {
    expect(
      diagnosis(
        write({
          onceOnly: ["ok"],
          idempotencyKey: true,
          resultOnlyField: "no_such",
        }),
      ),
    ).toBe("reports.create: 1 回だけ返す値の場所に ok を置かない");
  });

  it("書く操作でも、見本の種類の検査は同じ対象の決まりより先に出る", () => {
    expect(
      diagnosis(write({ sameTarget: undefined, examples: { byProject: {} } })),
    ).toBe("reports.create: プロジェクト別の見本は一覧の操作だけが持つ");
    expect(diagnosis(write({ sameTarget: undefined }))).toBe(
      "reports.create: 形の決まった書く操作が同じ対象の決まりを持たない",
    );
  });
});

describe("defineOperation の既定の値を検査が読む", () => {
  it.each<[string, Input, string | null]>([
    [
      "endpoint を省くと受け口 user の名前の形で照らす",
      read({ name: "machine.events.create" }),
      "操作の名前の形が受け口 user に合わない: machine.events.create",
    ],
    [
      "endpoint に undefined を渡すと省いたのと同じ",
      read({ endpoint: undefined }),
      null,
    ],
    [
      "features を省くと空として照らす",
      read({ features: undefined }),
      "reports.get: 受け口 user の操作は機能を 1 つ以上持つ",
    ],
    [
      "humanOnly を省くと never として、読み出しの道具を拒む",
      read({ mcpRead: "reports_get" }),
      "reports.get: 人だけでない操作は読み出しの道具を持たない",
    ],
    [
      "mcpRead を省くと null として、人だけの操作で拒む",
      read({ humanOnly: "always", delegationKind: null }),
      "reports.get: 人だけの操作は読み出しの道具を持つ",
    ],
    [
      "delegationKind を省くと null として、委任から呼べる操作で拒む",
      read({ delegationKind: undefined }),
      "reports.get: 委任から呼べる操作は委任の種類を持つ",
    ],
    [
      "idempotencyKey を省くと偽として、1 回だけ返す値を拒む",
      write({ onceOnly: ["item.report_id"] }),
      "reports.create: 1 回だけ返す値の場所は冪等の鍵を持つ操作だけが持つ",
    ],
    [
      "idempotencyKey を省くと偽として、結果の照会の項目を拒む",
      write({ resultOnlyField: "report_id" }),
      "reports.create: 結果の照会の項目は冪等キーを持つ操作だけが持つ",
    ],
    [
      "order を省くと null として、list でない操作が通る",
      read({ order: undefined }),
      null,
    ],
    [
      "fields を省くと null として、判別値の項目を拒む",
      write({
        after: [
          {
            read: "reports.get",
            target: "item.report_id",
            discriminator: "kind",
          },
        ],
      }),
      "reports.create: 書いた後の反映先の 1 個目の判別値の項目（after.discriminator）が入力欄の判別の鍵でない",
    ],
    [
      'sameTarget を省いた読む操作は "item" として通る',
      read({ sameTarget: undefined }),
      null,
    ],
    [
      "rowId を省いた list は通る",
      read({ name: "reports.list", result: okList(report) }),
      null,
    ],
    [
      "examples を省くと null として、拒む見本の検査を飛ばす",
      read({ examples: undefined }),
      null,
    ],
  ])("%s", (_label, def, message) => {
    expect(diagnosis(def)).toBe(message);
  });

  it("null を明示した値は既定と同じに照らす", () => {
    const op = defineOperation(
      read({
        mcpRead: null,
        allOrNothing: null,
        resultOnlyField: null,
        fields: null,
        targetId: null,
        rowId: null,
        order: null,
        examples: null,
      }),
    );
    expect(op.mcpRead).toBeNull();
    expect(op.allOrNothing).toBeNull();
    expect(op.resultOnlyField).toBeNull();
    expect(op.fields).toBeNull();
    expect(op.targetId).toBeNull();
    expect(op.rowId).toBeNull();
    expect(op.order).toBeNull();
    expect(op.examples).toBeNull();
  });

  it("undefined を渡した項目は省いたのと同じ定義になる", () => {
    const keys = [
      "endpoint",
      "humanOnly",
      "missionClosed",
      "closedInTab",
      "stepUp",
      "mcpRead",
      "ownerOnly",
      "allOrNothing",
      "maxItems",
      "idempotencyKey",
      "resultOnlyField",
      "secretFields",
      "onceOnly",
      "fields",
      "after",
      "targetId",
      "rowId",
      "secretInput",
      "syncOutbound",
      "periodic",
      "reasons",
      "auditKeys",
      "order",
      "examples",
      "description_en",
    ] as const;
    // zod の形は個体ごとに等しくならないため、両方に同じ形を渡す
    const shapes = {
      item: z.strictObject({ report_id: idOf("msg") }),
      result: okItem(report),
    };
    const withUndefined = read({
      ...shapes,
      ...(Object.fromEntries(
        keys.map((k) => [k, undefined]),
      ) as Partial<Input>),
    });
    expect(defineOperation(withUndefined)).toEqual(
      defineOperation(read(shapes)),
    );
  });

  it("拒む見本の検査は、既定の値を埋めた定義（省いた reasons と、操作の印に当たる共通の理由）で照らす", () => {
    const approval = z.strictObject({
      approval_id: idOf("apr"),
      version: z.int(),
    });
    const def = (refusal: string): Input =>
      write({
        name: "approvals.answer",
        item: approval,
        result: okItem(approval),
        sameTarget: ["approval_id"],
        after: [{ read: "approvals.get", target: "item.approval_id" }],
        examples: { refusals: { a: refusal } },
      });
    expect(diagnosis(def("version_mismatch"))).toBeNull();
    expect(diagnosis(def("not_found"))).toBeNull();
    expect(diagnosis(def("no_such_reason"))).toBe(
      "approvals.answer: 拒む見本の理由が、この操作のアイテムの失敗の理由に無い: 1 個目",
    );
  });

  it("一覧の行自身の ID の検査は、明示した rowId を行の形で照らす", () => {
    const list = (rowId: string): Input =>
      read({ name: "reports.list", result: okList(report), rowId });
    expect(diagnosis(list("report_id"))).toBeNull();
    expect(diagnosis(list("other_id"))).toBe(
      "reports.list: 一覧の行自身の ID の項目（rowId）が行の形に無い",
    );
  });
});

describe("defineOperation が返す定義", () => {
  it("明示した値をそのまま持つ", () => {
    const fields = z.strictObject({ title: z.string() });
    const item = z.strictObject({
      report_id: idOf("msg"),
      title: z.string(),
      idempotency_key: z.string(),
      lookup: z.boolean().optional(),
    });
    const result = okItem(
      z.strictObject({ report_id: idOf("msg"), token: z.string().nullable() }),
    );
    const examples = { normal: [] };
    const def: Input = {
      name: "machine.reports.create",
      endpoint: "machine",
      features: [],
      access: "write",
      humanOnly: "never",
      missionClosed: null,
      closedInTab: false,
      stepUp: false,
      mcpRead: null,
      delegationKind: null,
      ownerOnly: true,
      allOrNothing: { maxItems: 3 },
      maxItems: 5,
      idempotencyKey: true,
      sameTarget: ["report_id"],
      resultOnlyField: "lookup",
      secretFields: ["title"],
      onceOnly: ["item.token"],
      item,
      result,
      fields,
      after: [{ read: "reports.get", target: "result.item.report_id" }],
      targetId: null,
      rowId: null,
      secretInput: true,
      syncOutbound: true,
      periodic: true,
      reasons: [{ code: "report_closed", status: 409, when: "always", ground: "corruption" }],
      auditKeys: ["title"],
      order: null,
      examples,
      description_en: "create a report",
      owner: "#7",
    };
    const op = defineOperation(def);
    expect(op).toEqual({
      name: "machine.reports.create",
      entity: "reports",
      verb: "create",
      endpoint: "machine",
      route: "/v1/machine/reports/create",
      features: [],
      access: "write",
      humanOnly: "never",
      missionClosed: null,
      closedInTab: false,
      stepUp: false,
      mcpRead: null,
      delegationKind: null,
      ownerOnly: true,
      allOrNothing: { maxItems: 3 },
      maxItems: 5,
      idempotencyKey: true,
      sameTarget: ["report_id"],
      resultOnlyField: "lookup",
      secretFields: ["title"],
      onceOnly: ["item.token"],
      item,
      result,
      fields,
      after: [{ read: "reports.get", target: "result.item.report_id" }],
      targetId: null,
      rowId: null,
      secretInput: true,
      syncOutbound: true,
      periodic: true,
      reasons: [{ code: "report_closed", status: 409, when: "always", ground: "corruption" }],
      auditKeys: ["title"],
      order: null,
      examples,
      description_en: "create a report",
      owner: "#7",
    });
    // 形は写さず、同じ zod の形を持つ
    expect(op.item).toBe(item);
    expect(op.result).toBe(result);
    expect(op.fields).toBe(fields);
    expect(op.examples).toBe(examples);
  });

  it("入力に無い項目を定義に足さない", () => {
    const op = defineOperation({ ...read(), extra: 1 } as Input);
    expect(Object.hasOwn(op, "extra")).toBe(false);
    expect(Object.keys(op)).toHaveLength(36);
  });

  it("入力の値を書き換えない", () => {
    const def = read({ examples: { normal: [] } });
    const before = { ...def };
    const keys = Object.keys(def);
    defineOperation(def);
    expect(Object.keys(def)).toEqual(keys);
    expect(def).toEqual(before);
    expect(def.examples).toEqual({ normal: [] });
  });

  it("同じ入力から 2 回作った定義は等しい", () => {
    const def = write({
      idempotencyKey: true,
      after: [{ read: "reports.get", target: "item.report_id" }],
    });
    expect(defineOperation(def)).toStrictEqual(defineOperation(def));
  });

  it("description_en を省くと verb と entity から作る", () => {
    expect(
      defineOperation(
        read({
          name: "machine.logins.delete",
          endpoint: "machine",
          features: [],
          access: "write",
          delegationKind: null,
        }),
      ).description_en,
    ).toBe("delete logins");
  });
});
