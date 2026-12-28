import type { NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import { type SubPatrolReading, type SubPatrolValue, subPatrolValue } from "@nd-factory/contracts/rows/local/sub-patrols";
import { describe, expect, it } from "vitest";
import { ndfSettingRefusal } from "../src/ndf-setting.ts";
import { isSameSubPatrol, isSubPatrolWritten, ndfSubPatrolOf, readSubPatrol, SUB_PATROLS_KEY, subPatrolsWritable, withSubPatrol } from "../src/sub-patrols.ts";

// サブリポジトリの巡回の値と、NDF の `queue.sub_patrols` との変換（docs/nd-factory/detail/ndf-settings.md の「サブリポジトリの巡回」）

const discover = (every: number) => ({ kind: "discover", frequency: [{ trigger: "interval_seconds", every }] }) as const;
const CHOSEN = { mode: "chosen", kinds: [discover(86_400), { kind: "docs", frequency: [] }] } as const;
const NDF = { "acme/API": "same_as_main", "acme/docs": {}, "acme/lib": { discover: { interval_seconds: 86_400 }, docs: {} }, "acme/next": { brand_new: ["?"] } };

describe("NDF の値との変換", () => {
  it.each([
    ["acme/api", { mode: "same_as_main" }],
    ["acme/docs", { mode: "none" }],
    ["acme/lib", CHOSEN],
    ["acme/other", { mode: "unset" }],
    ["acme/next", null],
  ])("%s を読む", (repository, expected) => {
    expect(readSubPatrol(NDF, repository)).toEqual(expected);
  });

  it("設定が無ければ、まだ選んでいない。値の形が違えば、読めない", () => {
    expect([readSubPatrol(null, "acme/api"), readSubPatrol("x", "acme/api")]).toEqual([{ mode: "unset" }, null]);
  });

  it.each([{ mode: "none" }, { mode: "same_as_main" }, { mode: "chosen", kinds: [...CHOSEN.kinds] }] as SubPatrolValue[])("%j は、書いて読み直しても同じ値になる", (value) => {
    expect(readSubPatrol(withSubPatrol(null, "acme/api", value), "acme/api")).toEqual(value);
  });

  it("変えるサブリポジトリの値だけを替え、ほかは知らない形でも残す。書いてある名前の大文字と小文字は変えない", () => {
    expect(withSubPatrol(NDF, "acme/api", { mode: "none" })).toEqual({ ...NDF, "acme/API": {} });
  });

  it("同じ値かは、種類と契機の並びを見ずに比べる", () => {
    const reading = (...kinds: readonly object[]) => ({ mode: "chosen", kinds }) as unknown as SubPatrolReading;
    expect(isSameSubPatrol(reading(...CHOSEN.kinds), reading(...CHOSEN.kinds.toReversed()))).toBe(true);
    expect(isSameSubPatrol(reading(...CHOSEN.kinds), reading(CHOSEN.kinds[1], discover(3_600)))).toBe(false);
    expect(isSameSubPatrol({ mode: "none" }, { mode: "unset" })).toBe(false);
  });
});

describe("選べる値", () => {
  it.each([
    { mode: "chosen", kinds: [] },
    { mode: "chosen", kinds: [{ kind: "brand_new", frequency: [] }] },
    { mode: "chosen", kinds: [discover(0)] },
    { mode: "chosen", kinds: [{ kind: "docs", frequency: [{ trigger: "interval_seconds", every: 60 }] }] },
    { mode: "chosen", kinds: [{ kind: "debt", frequency: [{ trigger: "merged_pulls", every: 101 }] }] },
    { mode: "unset" },
  ])("%j は受けない", (value) => {
    expect(subPatrolValue.safeParse(value).success).toBe(false);
  });
  it("0 は、負債の契機を止める値として受ける", () => {
    expect(ndfSubPatrolOf(subPatrolValue.parse({ mode: "chosen", kinds: [{ kind: "debt", frequency: [{ trigger: "merged_pulls", every: 0 }, { trigger: "days", every: 0 }] }] }))).toEqual({ debt: { merged_pulls: 0, days: 0 } });
  });
});

it("同じ種類か同じ契機を 2 回書いた値は、NDF の形で表せない", () => {
  const written = (...kinds: readonly object[]) => isSubPatrolWritten(subPatrolValue.parse({ mode: "chosen", kinds }));
  expect(written(discover(60), { kind: "docs", frequency: [] })).toBe(true);
  expect(written(discover(60), discover(90))).toBe(false);
  expect(written({ kind: "debt", frequency: [{ trigger: "days", every: 1 }, { trigger: "days", every: 2 }] })).toBe(false);
});

describe("subPatrolsWritable", () => {
  const definition = (over: Partial<NdfSettingDefinition> = {}): NdfSettingDefinition => ({ key: SUB_PATROLS_KEY, description: "", description_en: null, unit: null, class: "normal", scopes: ["repo"], pending: false, settable: true, ...over });

  it("値がオブジェクトのキーを、この操作からだけ受ける。一般の入力では断る", () => {
    expect(subPatrolsWritable([definition()])).toBe(true);
    expect(ndfSettingRefusal(definition(), "repo", '{"acme/api":{}}')).toBe("ndf_setting_not_allowed");
  });

  it.each<[string, NdfSettingDefinition[]]>([
    ["この設定を知らない NDF", []],
    ["前の印も知っている NDF", [definition(), definition({ key: "queue.sub_repository" })]],
    ["実行を決める区分", [definition({ class: "command" })]],
    ["コマンドから書けないキー", [definition({ settable: false })]],
    ["リポジトリに置けないキー", [definition({ scopes: ["pc"] })]],
  ])("%sでは書けない", (_name, definitions) => {
    expect(subPatrolsWritable(definitions)).toBe(false);
  });
});
