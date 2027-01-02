import { describe, expect, it } from "vitest";
import { z } from "zod";
import { idOf } from "../src/ids.ts";
import { FEATURE_DISABLED } from "../src/feature-flags.ts";
import { defineOperation, MAX_ITEMS, missionClosedPath, okList, OperationDefinitionError, type OperationInput, type ResultShape, type Shape } from "../src/operation.ts";
import { reportsGetInput } from "./fixtures/report-input.ts";

// defineOperation が直接照らす印（受け口と機能・読む操作が持てない印・全部か無かの上限・人だけの操作・委任・並び）の今の振る舞いを固定する。
// 診断の文と、違反が重なったときにどの診断が先に出るかを、印の検査を関数へ出す前後で変えないためのテスト

type Input = OperationInput<string, Shape, ResultShape>;

const report = z.strictObject({ report_id: idOf("msg") });

function write(over: Partial<Input> = {}): Input {
  return reportsGetInput(report, { name: "reports.create", access: "write", delegationKind: "manage", ...over });
}

function machine(over: Partial<Input> = {}): Input {
  return write({ name: "machine.events.create", endpoint: "machine", features: [], delegationKind: null, ...over });
}

const CLOSED = { humanOnly: "always", mcpRead: "reports.list", delegationKind: null } as const;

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

describe("defineOperation の印の検査の診断", () => {
  it.each<[string, Input, string]>([
    ["受け口 user で機能が無い", reportsGetInput(report, { features: [] }), "reports.get: 受け口 user の操作は機能を 1 つ以上持つ"],
    ["受け口 user で機能を省く", reportsGetInput(report, { features: undefined }), "reports.get: 受け口 user の操作は機能を 1 つ以上持つ"],
    ["受け口 machine に機能", machine({ features: ["F8"] }), "machine.events.create: 受け口 user でない操作は機能を持たない"],
    ["受け口 machine に機能", machine({ features: ["F8"] }), "machine.events.create: 受け口 user でない操作は機能を持たない"],
    ["読む操作に冪等の鍵", reportsGetInput(report, { idempotencyKey: true }), "reports.get: 読む操作は冪等の鍵を持たない"],
    ["読む操作に全部か無か", reportsGetInput(report, { allOrNothing: { maxItems: 10 } }), "reports.get: 読む操作は全部か無かを持たない"],
    ["読む操作に外へ働きかける印", reportsGetInput(report, { syncOutbound: true }), "reports.get: 読む操作は外へ働きかける印を持たない"],
    ["全部か無かの上限が 0", write({ allOrNothing: { maxItems: 0 } }), "reports.create: 全部か無かの上限は 1〜100 の整数: 0"],
    ["全部か無かの上限が負", write({ allOrNothing: { maxItems: -1 } }), "reports.create: 全部か無かの上限は 1〜100 の整数: -1"],
    ["全部か無かの上限が上限を超える", write({ allOrNothing: { maxItems: MAX_ITEMS + 1 } }), "reports.create: 全部か無かの上限は 1〜100 の整数: 101"],
    ["全部か無かの上限が整数でない", write({ allOrNothing: { maxItems: 1.5 } }), "reports.create: 全部か無かの上限は 1〜100 の整数: 1.5"],
    ["全部か無かの上限が NaN", write({ allOrNothing: { maxItems: Number.NaN } }), "reports.create: 全部か無かの上限は 1〜100 の整数: NaN"],
    ["全部か無かの上限が無限", write({ allOrNothing: { maxItems: Number.POSITIVE_INFINITY } }), "reports.create: 全部か無かの上限は 1〜100 の整数: Infinity"],
    ["要素の数の上限が 0", reportsGetInput(report, { maxItems: 0 }), "reports.get: 要素の数の上限は 1〜100 の整数: 0"],
    ["要素の数の上限が上限を超える", reportsGetInput(report, { maxItems: MAX_ITEMS + 1 }), "reports.get: 要素の数の上限は 1〜100 の整数: 101"],
    ["人だけの操作に読み出しの道具が無い", write({ humanOnly: "always", delegationKind: null }), "reports.create: 人だけの操作は読み出しの道具を持つ"],
    ["人だけの操作の読み出しの道具が null", write({ humanOnly: "always", mcpRead: null, delegationKind: null }), "reports.create: 人だけの操作は読み出しの道具を持つ"],
    ["人だけでない操作に読み出しの道具", write({ mcpRead: "reports.list" }), "reports.create: 人だけでない操作は読み出しの道具を持たない"],
    ["人だけの印を省いた操作に読み出しの道具", write({ humanOnly: undefined, mcpRead: "reports.list" }), "reports.create: 人だけでない操作は読み出しの道具を持たない"],
    ["委任から呼べる操作に委任の種類が無い", write({ delegationKind: null }), "reports.create: 委任から呼べる操作は委任の種類を持つ"],
    ["委任の種類を省く", write({ delegationKind: undefined }), "reports.create: 委任から呼べる操作は委任の種類を持つ"],
    ["要素ごとに人だけの操作に委任の種類が無い", write({ humanOnly: "per_item", delegationKind: null }), "reports.create: 委任から呼べる操作は委任の種類を持つ"],
    ["人だけの操作に委任の種類", write({ humanOnly: "always", mcpRead: "reports.list", delegationKind: "manage" }), "reports.create: 委任から呼べない操作は委任の種類を持たない"],
    ["受け口 machine に委任の種類", machine({ delegationKind: "run" }), "machine.events.create: 委任から呼べない操作は委任の種類を持たない"],
    ["受け口 machine に委任の種類", machine({ delegationKind: "run" }), "machine.events.create: 委任から呼べない操作は委任の種類を持たない"],
    ["人だけでない操作にミッションの証明に閉じる印", write({ missionClosed: { when: "always", path: "/" } }), "reports.create: ミッションの証明に閉じる印は、人だけの操作が持つ"],
    ["人だけでない操作につないだタブに閉じる印", write({ closedInTab: true }), "reports.create: つないだタブに閉じる印は、人だけの操作が持つ"],
    ["つないだタブに閉じない操作に追加認証の印", write({ ...CLOSED, stepUp: true, missionClosed: { when: "always", path: "/" }, reasons: [FEATURE_DISABLED] }), "reports.create: 追加認証の要る操作は、ミッションの証明とつないだタブに閉じる"],
    ["ミッションの証明に閉じない操作に追加認証の印", write({ ...CLOSED, stepUp: true, closedInTab: true, missionClosed: null, reasons: [FEATURE_DISABLED] }), "reports.create: 追加認証の要る操作は、ミッションの証明とつないだタブに閉じる"],
    ["追加認証の要る操作に、トグルが Off の間の理由が無い", write({ ...CLOSED, stepUp: true, closedInTab: true, missionClosed: { when: "always", path: "/" } }), "reports.create: 追加認証の要る操作は、トグルが Off の間に断る理由 feature_disabled を持つ"],
    ["本人が押すページの path の項目がアイテムに無い", write({ ...CLOSED, missionClosed: { when: "always", path: "/t/{team_id}" } }), "reports.create: 本人が押すページの path の項目がアイテムに無い: team_id"],
    ["list でない読む操作に並び", reportsGetInput(report, { order: "created_at の古い順" }), "reports.get: 並びは list の操作だけが持つ"],
    ["list でない書く操作に並び", write({ order: "created_at の古い順" }), "reports.create: 並びは list の操作だけが持つ"],
    ["受け口 machine の list でない操作に並び", machine({ order: "seq の順" }), "machine.events.create: 並びは list の操作だけが持つ"],
  ])("%s", (_why, def, message) => {
    expect(diagnosis(def)).toBe(message);
  });
});

describe("defineOperation の印の検査が通す定義", () => {
  it("全部か無かの上限は 1 と MAX_ITEMS の両端を置け、そのまま持つ", () => {
    expect(defineOperation(write({ allOrNothing: { maxItems: 1 } })).allOrNothing).toEqual({ maxItems: 1 });
    expect(defineOperation(write({ allOrNothing: { maxItems: MAX_ITEMS } })).allOrNothing).toEqual({ maxItems: MAX_ITEMS });
  });

  it("全部か無かを null にした読む操作は通る", () => {
    expect(defineOperation(reportsGetInput(report, { allOrNothing: null })).allOrNothing).toBeNull();
  });

  it("冪等の鍵の偽と外へ働きかける印の偽は読む操作でも通る", () => {
    const op = defineOperation(reportsGetInput(report, { idempotencyKey: false, syncOutbound: false }));
    expect(op.idempotencyKey).toBe(false);
    expect(op.syncOutbound).toBe(false);
  });

  it("定期の通信の印は、書かなければ偽で、書いたときだけ持つ", () => {
    expect(defineOperation(machine()).periodic).toBe(false);
    expect(defineOperation(machine({ periodic: true })).periodic).toBe(true);
  });

  it("書く操作は冪等の鍵・全部か無か・外へ働きかける印をどれも持てる", () => {
    const op = defineOperation(write({ idempotencyKey: true, allOrNothing: { maxItems: 10 }, syncOutbound: true }));
    expect(op.idempotencyKey).toBe(true);
    expect(op.allOrNothing).toEqual({ maxItems: 10 });
    expect(op.syncOutbound).toBe(true);
  });

  it("要素ごとに人だけの操作は読み出しの道具を持たず、委任の種類を持つ", () => {
    const op = defineOperation(write({ humanOnly: "per_item" }));
    expect(op.humanOnly).toBe("per_item");
    expect(op.mcpRead).toBeNull();
    expect(op.delegationKind).toBe("manage");
  });

  // 読み出しの道具を照らすのは always（持つ）と never（持たない）だけで、per_item はどちらでも通る
  it("要素ごとに人だけの操作は読み出しの道具を持っても通る", () => {
    const op = defineOperation(write({ humanOnly: "per_item", mcpRead: "reports.list" }));
    expect(op.mcpRead).toBe("reports.list");
    expect(op.delegationKind).toBe("manage");
  });

  it("受け口 user の人だけの操作は委任の種類を省ける", () => {
    const op = defineOperation(write({ humanOnly: "always", mcpRead: "reports.list", delegationKind: undefined }));
    expect(op.delegationKind).toBeNull();
    expect(op.mcpRead).toBe("reports.list");
  });

  it("受け口 user でない操作は機能と委任の種類を省ける", () => {
    for (const def of [machine({ features: undefined, delegationKind: undefined })]) {
      const op = defineOperation(def);
      expect(op.features).toEqual([]);
      expect(op.delegationKind).toBeNull();
    }
  });

  it("受け口 user でない人だけの操作は読み出しの道具を持ち、委任の種類を持たない", () => {
    const op = defineOperation(machine({ humanOnly: "always", mcpRead: "reports.list" }));
    expect(op.humanOnly).toBe("always");
    expect(op.delegationKind).toBeNull();
  });

  it("受け口 user でない要素ごとに人だけの操作は委任の種類を持たない", () => {
    expect(diagnosis(machine({ humanOnly: "per_item" }))).toBeNull();
    expect(diagnosis(machine({ humanOnly: "per_item", delegationKind: "run" }))).toBe("machine.events.create: 委任から呼べない操作は委任の種類を持たない");
  });

  it("list の操作は並びを持ち、並びを null にした list でない操作は通る", () => {
    const list = defineOperation(
      reportsGetInput(report, { name: "reports.list", item: z.strictObject({}), result: okList(report), order: "created_at の古い順" }),
    );
    expect(list.order).toBe("created_at の古い順");
    expect(defineOperation(reportsGetInput(report, { order: null })).order).toBeNull();
  });
});

// 違反が重なると、先に照らす印の診断だけが出る。照らす順は
// 名前 → 機能（受け口 user）→ 機能（受け口 user でない）→ 読む操作の冪等の鍵 → 読む操作の全部か無か → 読む操作の外へ働きかける印 →
// 全部か無かの上限 → 人だけの操作の読み出しの道具 → 人だけでない操作の読み出しの道具 → 委任の種類が要る → 委任の種類が要らない → 並び →
// 理由 → 成功の結果 → …
describe("defineOperation の印の検査の順", () => {
  it.each<[string, Input, string]>([
    ["名前の形が機能より先", reportsGetInput(report, { name: "Reports.get", features: [] }), "操作の名前の形が受け口 user に合わない: Reports.get"],
    ["機能が無いのが読む操作の冪等の鍵より先", reportsGetInput(report, { features: [], idempotencyKey: true }), "reports.get: 受け口 user の操作は機能を 1 つ以上持つ"],
    ["受け口 user でない機能が読む操作の冪等の鍵より先", machine({ access: "read", features: ["F8"], idempotencyKey: true }), "machine.events.create: 受け口 user でない操作は機能を持たない"],
    ["読む操作の冪等の鍵が全部か無かより先", reportsGetInput(report, { idempotencyKey: true, allOrNothing: { maxItems: 0 } }), "reports.get: 読む操作は冪等の鍵を持たない"],
    ["読む操作の全部か無かが外へ働きかける印より先", reportsGetInput(report, { allOrNothing: { maxItems: 0 }, syncOutbound: true }), "reports.get: 読む操作は全部か無かを持たない"],
    ["読む操作の外へ働きかける印が人だけの操作より先", reportsGetInput(report, { syncOutbound: true, humanOnly: "always" }), "reports.get: 読む操作は外へ働きかける印を持たない"],
    ["全部か無かの上限が人だけの操作より先", write({ allOrNothing: { maxItems: 0 }, humanOnly: "always" }), "reports.create: 全部か無かの上限は 1〜100 の整数: 0"],
    ["人だけの操作の読み出しの道具が委任の種類より先", write({ humanOnly: "always" }), "reports.create: 人だけの操作は読み出しの道具を持つ"],
    ["人だけでない操作の読み出しの道具が委任の種類より先", write({ mcpRead: "reports.list", delegationKind: null }), "reports.create: 人だけでない操作は読み出しの道具を持たない"],
    ["委任の種類が並びより先", write({ delegationKind: null, order: "created_at の古い順" }), "reports.create: 委任から呼べる操作は委任の種類を持つ"],
    ["委任の種類が要らないのが並びより先", machine({ delegationKind: "run", order: "seq の順" }), "machine.events.create: 委任から呼べない操作は委任の種類を持たない"],
    [
      "並びが理由より先",
      write({ order: "created_at の古い順", reasons: [{ code: "not_found", status: 404, when: "always", ground: "visibility" }] }),
      "reports.create: 並びは list の操作だけが持つ",
    ],
    ["並びが成功の結果より先", write({ order: "created_at の古い順", result: z.strictObject({ ok: z.literal(true) }) as never }), "reports.create: 並びは list の操作だけが持つ"],
    [
      "印が通れば理由を照らす",
      write({ reasons: [{ code: "not_found", status: 404, when: "always", ground: "visibility" }] }),
      "reports.create: 共通の理由のコードを書いている: not_found",
    ],
  ])("%s", (_why, def, message) => {
    expect(diagnosis(def)).toBe(message);
  });
});

describe("missionClosedPath", () => {
  const closed = { when: "always", path: "/t/{team_id}?item={item}" } as const;

  it("path の項目を、要素の値を URL の形にして埋める", () => {
    expect(missionClosedPath(closed, { team_id: "team_a", item: "a&b=c" })).toBe("/t/team_a?item=a%26b%3Dc");
  });

  it("要素から項目を取れなければトップページにする", () => {
    expect(missionClosedPath(closed, { team_id: "team_a" })).toBe("/");
    expect(missionClosedPath(closed, undefined)).toBe("/");
  });
});
