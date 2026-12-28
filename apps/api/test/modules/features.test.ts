import { RUNTIME_FEATURES } from "@nd-factory/contracts/machine-endpoint";
import { RUNTIME_FEATURES_MAX } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { runtimeFacts, supportsFeature } from "../../src/modules/machines/features.ts";

// nd ランタイムが使える機能の有無（runtime-update.md の「使える機能の知らせ」）

describe("supportsFeature", () => {
  it.each([
    ["0.3.9", []],
    ["0.4.0", ["runtime_update"]],
    ["0.8.0", ["runtime_update", "consultation"]],
    ["0.12.0", ["runtime_update", "consultation", "continue_run"]],
    ["0.13.3", ["runtime_update", "consultation", "continue_run"]],
    // 日付のバージョンは、知らせが無ければ機能も無い。番号からは決めない
    ["2026.1216.2230", []],
  ])("機能を知らせない %s は、0.x の番号からだけ決める", (version, expected) => {
    expect((["runtime_update", "consultation", "continue_run", "repository_settings"] as const).filter((feature) => supportsFeature({ runtime_version: version }, feature))).toEqual(expected);
  });

  it("知らせがあれば、番号によらず知らせだけで決める", () => {
    const facts = runtimeFacts("2026.1216.2230", "consultation");
    expect(supportsFeature(facts, "consultation")).toBe(true);
    expect(supportsFeature(facts, "continue_run")).toBe(false);
    expect(supportsFeature(runtimeFacts("0.13.3", ""), "consultation")).toBe(false);
  });

  it("まだ何も届いていないマシンは、どの機能も使えない", () => {
    expect(supportsFeature({}, "runtime_update")).toBe(false);
  });

  it("形の違う名前と多すぎる名前は、行に書かない", () => {
    expect(runtimeFacts("2026.1216.2230", `a b,${"x".repeat(65)},,ok`).runtime_features).toEqual(["ok"]);
    // 今の nd ランタイムの知らせは、1 つも切れずに残る
    expect(runtimeFacts("2026.1216.2230", RUNTIME_FEATURES.join(",")).runtime_features).toEqual(RUNTIME_FEATURES);
    expect(runtimeFacts("2026.1216.2230", Array.from({ length: RUNTIME_FEATURES_MAX + 8 }, () => "ok").join(",")).runtime_features).toHaveLength(RUNTIME_FEATURES_MAX);
  });
});
