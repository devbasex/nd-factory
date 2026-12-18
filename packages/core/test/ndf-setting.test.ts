import type { NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { ndfSettingRefusal, sameNdfValue } from "../src/ndf-setting.ts";

// 画面から変えられるキーと値の規則（docs/nd-factory/detail/ndf-settings.md の「守り」）。キーの名前は作り物

const definition = (over: Partial<NdfSettingDefinition> = {}): NdfSettingDefinition => ({ key: "sample.limit", description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc"], pending: false, settable: true, rule: { type: "integer", minimum: 1, maximum: 10 }, ...over });

describe("ndfSettingRefusal", () => {
  it.each<[string, NdfSettingDefinition | undefined]>([
    ["定義に無いキー", undefined],
    ["コマンドの区分", definition({ class: "command" })],
    ["守りの区分", definition({ class: "guard" })],
    ["知らない区分", definition({ class: "brand_new" })],
    ["置けないスコープ", definition({ scopes: ["repo"] })],
    ["NDF がコマンドから書かせないキー", definition({ settable: false })],
    ["まだ使わないキー", definition({ pending: true })],
    ["別の画面で決めるキー", definition({ managed: "concurrency" })],
    ["形を表せないキー", definition({ rule: undefined })],
  ])("%sは、値の形によらず、削除も断る", (_name, given) => {
    expect([ndfSettingRefusal(given, "user", "3"), ndfSettingRefusal(given, "user", null)]).toEqual(["ndf_setting_not_allowed", "ndf_setting_not_allowed"]);
  });

  it.each<[NdfSettingDefinition["rule"], string[], string[]]>([
    [{ type: "integer", minimum: 1, maximum: 10 }, ["1", "10"], ["0", "11", "1.5", '"3"', "null", "{", "[1]"]],
    [{ type: "number", exclusiveMinimum: 0 }, ["0.5"], ["0", "-1", "true"]],
    [{ type: "boolean" }, ["true", "false"], ["0", '"true"']],
    [{ type: "string", enum: ["low", "high"] }, ['"low"'], ['"medium"', "low", '""']],
    [{ type: "string", pattern: "^[a-z]+$", maxLength: 5 }, ['"abc"'], ['"ABC"', '"abcdef"', "1"]],
    [{ type: "string" }, ['"C0123"'], [`"ghp_${"A1b2".repeat(9)}"`]],
  ])("形 %j に合う値だけを通す", (rule, good, bad) => {
    for (const value of good) expect([value, ndfSettingRefusal(definition({ rule }), "pc", value)]).toEqual([value, null]);
    for (const value of bad) expect([value, ndfSettingRefusal(definition({ rule }), "pc", value)]).toEqual([value, "ndf_setting_invalid"]);
    expect(ndfSettingRefusal(definition({ rule }), "pc", null)).toBeNull();
  });
});

it("コンテナの値は、コンテナに置けるキーだけを変えられる", () => {
  expect([ndfSettingRefusal(definition(), "container", "3"), ndfSettingRefusal(definition({ scopes: ["container"] }), "container", "3")]).toEqual(["ndf_setting_not_allowed", null]);
});

it("同じ値は、書き方が違っても同じとみなす。値が無いことは、null の値と分ける", () => {
  expect([sameNdfValue("3", "3.0"), sameNdfValue(null, null), sameNdfValue(null, "null"), sameNdfValue("3", "4"), sameNdfValue("{", "{")]).toEqual([true, true, false, false, false]);
});
