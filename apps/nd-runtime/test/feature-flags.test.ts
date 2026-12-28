import { FEATURE_FLAG_NAMES } from "@nd-factory/contracts/feature-flags";
import { heartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import { createFeatureFlagHolder } from "../src/feature-flags.ts";

// ハートビートの応答で受けるフィーチャートグル（#1750）

const OLD_API_RESPONSE = { request_interval_seconds: 60, token: "ndfm_example" };

describe("createFeatureFlagHolder", () => {
  it("応答に feature_flags の無い古い API でも、応答を読めて、既定値によらず、どのフラグも Off になる", () => {
    const parsed = heartbeatResponse.safeParse(OLD_API_RESPONSE);
    expect(parsed.success).toBe(true);
    const flags = createFeatureFlagHolder();
    flags.accept(parsed.data?.feature_flags);
    expect(FEATURE_FLAG_NAMES.filter((name) => flags.isOn(name))).toEqual([]);
  });

  it("受けた値を使い、載っていない名前は Off", () => {
    const parsed = heartbeatResponse.parse({ ...OLD_API_RESPONSE, feature_flags: [{ name: "notice.web_push", on: true }] });
    const flags = createFeatureFlagHolder();
    flags.accept(parsed.feature_flags);
    expect(flags.isOn("notice.web_push")).toBe(true);
    expect(flags.isOn("notice.slack")).toBe(false);
  });

  it("次の応答に値が無ければ、前に受けた値を捨てて Off に戻す", () => {
    const flags = createFeatureFlagHolder();
    flags.accept([{ name: "notice.web_push", on: true }]);
    flags.accept(undefined);
    expect(flags.isOn("notice.web_push")).toBe(false);
  });

  it("この版の知らない名前が載っても、応答全体を捨てない", () => {
    const parsed = heartbeatResponse.safeParse({ ...OLD_API_RESPONSE, feature_flags: [{ name: "future.feature", on: true }] });
    expect(parsed.success).toBe(true);
  });
});
