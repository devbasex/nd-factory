import { describe, expect, it } from "vitest";
import { z } from "zod";
import { idOf } from "../src/ids.ts";
import { defineOperation, MAX_ITEMS, okList, OperationDefinitionError, type OperationInput, type ResultShape, type Shape } from "../src/operation.ts";
import { sprintsGetInput } from "./fixtures/sprint-input.ts";

// defineOperation が直接照らす印（受け口と機能・読む操作が持てない印・全部か無かの上限・人だけの操作・委任・並び）の今の振る舞いを固定する。
// 診断の文と、違反が重なったときにどの診断が先に出るかを、印の検査を関数へ出す前後で変えないためのテスト

type Input = OperationInput<string, Shape, ResultShape>;

const sprint = z.strictObject({ sprint_id: idOf("spr") });

function write(over: Partial<Input> = {}): Input {
  return sprintsGetInput(sprint, { name: "sprints.create", access: "write", delegationKind: "manage", ...over });
}

function runner(over: Partial<Input> = {}): Input {
  return write({ name: "runner.events.create", endpoint: "runner", features: [], delegationKind: null, ...over });
}

function machine(over: Partial<Input> = {}): Input {
  return write({ name: "machine.events.create", endpoint: "machine", features: [], delegationKind: null, ...over });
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

describe("defineOperation の印の検査の診断", () => {
  it.each<[string, Input, string]>([
    ["受け口 user で機能が無い", sprintsGetInput(sprint, { features: [] }), "sprints.get: 受け口 user の操作は機能を 1 つ以上持つ"],
    ["受け口 user で機能を省く", sprintsGetInput(sprint, { features: undefined }), "sprints.get: 受け口 user の操作は機能を 1 つ以上持つ"],
    ["受け口 runner に機能", runner({ features: ["F8"] }), "runner.events.create: 受け口 user でない操作は機能を持たない"],
    ["受け口 machine に機能", machine({ features: ["F8"] }), "machine.events.create: 受け口 user でない操作は機能を持たない"],
    ["読む操作に冪等の鍵", sprintsGetInput(sprint, { idempotencyKey: true }), "sprints.get: 読む操作は冪等の鍵を持たない"],
    ["読む操作に全部か無か", sprintsGetInput(sprint, { allOrNothing: { maxItems: 10 } }), "sprints.get: 読む操作は全部か無かを持たない"],
    ["読む操作に外へ働きかける印", sprintsGetInput(sprint, { syncOutbound: true }), "sprints.get: 読む操作は外へ働きかける印を持たない"],
    ["全部か無かの上限が 0", write({ allOrNothing: { maxItems: 0 } }), "sprints.create: 全部か無かの上限は 1〜100 の整数: 0"],
    ["全部か無かの上限が負", write({ allOrNothing: { maxItems: -1 } }), "sprints.create: 全部か無かの上限は 1〜100 の整数: -1"],
    ["全部か無かの上限が上限を超える", write({ allOrNothing: { maxItems: MAX_ITEMS + 1 } }), "sprints.create: 全部か無かの上限は 1〜100 の整数: 101"],
    ["全部か無かの上限が整数でない", write({ allOrNothing: { maxItems: 1.5 } }), "sprints.create: 全部か無かの上限は 1〜100 の整数: 1.5"],
    ["全部か無かの上限が NaN", write({ allOrNothing: { maxItems: Number.NaN } }), "sprints.create: 全部か無かの上限は 1〜100 の整数: NaN"],
    ["全部か無かの上限が無限", write({ allOrNothing: { maxItems: Number.POSITIVE_INFINITY } }), "sprints.create: 全部か無かの上限は 1〜100 の整数: Infinity"],
    ["人だけの操作に読み出しの道具が無い", write({ humanOnly: "always", delegationKind: null }), "sprints.create: 人だけの操作は読み出しの道具を持つ"],
    ["人だけの操作の読み出しの道具が null", write({ humanOnly: "always", mcpRead: null, delegationKind: null }), "sprints.create: 人だけの操作は読み出しの道具を持つ"],
    ["人だけでない操作に読み出しの道具", write({ mcpRead: "sprints.list" }), "sprints.create: 人だけでない操作は読み出しの道具を持たない"],
    ["人だけの印を省いた操作に読み出しの道具", write({ humanOnly: undefined, mcpRead: "sprints.list" }), "sprints.create: 人だけでない操作は読み出しの道具を持たない"],
    ["委任から呼べる操作に委任の種類が無い", write({ delegationKind: null }), "sprints.create: 委任から呼べる操作は委任の種類を持つ"],
    ["委任の種類を省く", write({ delegationKind: undefined }), "sprints.create: 委任から呼べる操作は委任の種類を持つ"],
    ["要素ごとに人だけの操作に委任の種類が無い", write({ humanOnly: "per_item", delegationKind: null }), "sprints.create: 委任から呼べる操作は委任の種類を持つ"],
    ["人だけの操作に委任の種類", write({ humanOnly: "always", mcpRead: "sprints.list", delegationKind: "manage" }), "sprints.create: 委任から呼べない操作は委任の種類を持たない"],
    ["受け口 runner に委任の種類", runner({ delegationKind: "run" }), "runner.events.create: 委任から呼べない操作は委任の種類を持たない"],
    ["受け口 machine に委任の種類", machine({ delegationKind: "run" }), "machine.events.create: 委任から呼べない操作は委任の種類を持たない"],
    ["list でない読む操作に並び", sprintsGetInput(sprint, { order: "created_at の古い順" }), "sprints.get: 並びは list の操作だけが持つ"],
    ["list でない書く操作に並び", write({ order: "created_at の古い順" }), "sprints.create: 並びは list の操作だけが持つ"],
    ["受け口 runner の list でない操作に並び", runner({ order: "seq の順" }), "runner.events.create: 並びは list の操作だけが持つ"],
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
    expect(defineOperation(sprintsGetInput(sprint, { allOrNothing: null })).allOrNothing).toBeNull();
  });

  it("冪等の鍵の偽と外へ働きかける印の偽は読む操作でも通る", () => {
    const op = defineOperation(sprintsGetInput(sprint, { idempotencyKey: false, syncOutbound: false }));
    expect(op.idempotencyKey).toBe(false);
    expect(op.syncOutbound).toBe(false);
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
    const op = defineOperation(write({ humanOnly: "per_item", mcpRead: "sprints.list" }));
    expect(op.mcpRead).toBe("sprints.list");
    expect(op.delegationKind).toBe("manage");
  });

  it("受け口 user の人だけの操作は委任の種類を省ける", () => {
    const op = defineOperation(write({ humanOnly: "always", mcpRead: "sprints.list", delegationKind: undefined }));
    expect(op.delegationKind).toBeNull();
    expect(op.mcpRead).toBe("sprints.list");
  });

  it("受け口 user でない操作は機能と委任の種類を省ける", () => {
    for (const def of [runner({ features: undefined, delegationKind: undefined }), machine({ features: undefined, delegationKind: undefined })]) {
      const op = defineOperation(def);
      expect(op.features).toEqual([]);
      expect(op.delegationKind).toBeNull();
    }
  });

  it("受け口 user でない人だけの操作は読み出しの道具を持ち、委任の種類を持たない", () => {
    const op = defineOperation(runner({ humanOnly: "always", mcpRead: "sprints.list" }));
    expect(op.humanOnly).toBe("always");
    expect(op.delegationKind).toBeNull();
  });

  it("受け口 user でない要素ごとに人だけの操作は委任の種類を持たない", () => {
    expect(diagnosis(runner({ humanOnly: "per_item" }))).toBeNull();
    expect(diagnosis(runner({ humanOnly: "per_item", delegationKind: "run" }))).toBe("runner.events.create: 委任から呼べない操作は委任の種類を持たない");
  });

  it("list の操作は並びを持ち、並びを null にした list でない操作は通る", () => {
    const list = defineOperation(
      sprintsGetInput(sprint, { name: "sprints.list", item: z.strictObject({}), result: okList(sprint), order: "created_at の古い順" }),
    );
    expect(list.order).toBe("created_at の古い順");
    expect(defineOperation(sprintsGetInput(sprint, { order: null })).order).toBeNull();
  });
});

// 違反が重なると、先に照らす印の診断だけが出る。照らす順は
// 名前 → 機能（受け口 user）→ 機能（受け口 user でない）→ 読む操作の冪等の鍵 → 読む操作の全部か無か → 読む操作の外へ働きかける印 →
// 全部か無かの上限 → 人だけの操作の読み出しの道具 → 人だけでない操作の読み出しの道具 → 委任の種類が要る → 委任の種類が要らない → 並び →
// 理由 → 成功の結果 → …
describe("defineOperation の印の検査の順", () => {
  it.each<[string, Input, string]>([
    ["名前の形が機能より先", sprintsGetInput(sprint, { name: "Sprints.get", features: [] }), "操作の名前の形が受け口 user に合わない: Sprints.get"],
    ["機能が無いのが読む操作の冪等の鍵より先", sprintsGetInput(sprint, { features: [], idempotencyKey: true }), "sprints.get: 受け口 user の操作は機能を 1 つ以上持つ"],
    ["受け口 user でない機能が読む操作の冪等の鍵より先", runner({ access: "read", features: ["F8"], idempotencyKey: true }), "runner.events.create: 受け口 user でない操作は機能を持たない"],
    ["読む操作の冪等の鍵が全部か無かより先", sprintsGetInput(sprint, { idempotencyKey: true, allOrNothing: { maxItems: 0 } }), "sprints.get: 読む操作は冪等の鍵を持たない"],
    ["読む操作の全部か無かが外へ働きかける印より先", sprintsGetInput(sprint, { allOrNothing: { maxItems: 0 }, syncOutbound: true }), "sprints.get: 読む操作は全部か無かを持たない"],
    ["読む操作の外へ働きかける印が人だけの操作より先", sprintsGetInput(sprint, { syncOutbound: true, humanOnly: "always" }), "sprints.get: 読む操作は外へ働きかける印を持たない"],
    ["全部か無かの上限が人だけの操作より先", write({ allOrNothing: { maxItems: 0 }, humanOnly: "always" }), "sprints.create: 全部か無かの上限は 1〜100 の整数: 0"],
    ["人だけの操作の読み出しの道具が委任の種類より先", write({ humanOnly: "always" }), "sprints.create: 人だけの操作は読み出しの道具を持つ"],
    ["人だけでない操作の読み出しの道具が委任の種類より先", write({ mcpRead: "sprints.list", delegationKind: null }), "sprints.create: 人だけでない操作は読み出しの道具を持たない"],
    ["委任の種類が並びより先", write({ delegationKind: null, order: "created_at の古い順" }), "sprints.create: 委任から呼べる操作は委任の種類を持つ"],
    ["委任の種類が要らないのが並びより先", runner({ delegationKind: "run", order: "seq の順" }), "runner.events.create: 委任から呼べない操作は委任の種類を持たない"],
    [
      "並びが理由より先",
      write({ order: "created_at の古い順", reasons: [{ code: "not_found", status: 404, when: "always" }] }),
      "sprints.create: 並びは list の操作だけが持つ",
    ],
    ["並びが成功の結果より先", write({ order: "created_at の古い順", result: z.strictObject({ ok: z.literal(true) }) as never }), "sprints.create: 並びは list の操作だけが持つ"],
    [
      "印が通れば理由を照らす",
      write({ reasons: [{ code: "not_found", status: 404, when: "always" }] }),
      "sprints.create: 共通の理由のコードを書いている: not_found",
    ],
  ])("%s", (_why, def, message) => {
    expect(diagnosis(def)).toBe(message);
  });
});
