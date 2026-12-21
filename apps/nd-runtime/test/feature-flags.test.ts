import { heartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import { createFeatureFlagHolder } from "../src/feature-flags.ts";

// ハートビートの応答で受けるフィーチャートグル（#1750）

const OLD_API_RESPONSE = { request_interval_seconds: 60, token: "ndfm_example" };

describe("createFeatureFlagHolder", () => {
  it("応答に feature_flags の無い古い API でも、応答を読めて、どのフラグも既定値の Off になる", () => {
    const parsed = heartbeatResponse.safeParse(OLD_API_RESPONSE);
    expect(parsed.success).toBe(true);
    const flags = createFeatureFlagHolder();
    flags.accept(parsed.data?.feature_flags);
    expect(flags.isOn("notice.web_push")).toBe(false);
    expect(flags.isOn("notice.slack")).toBe(false);
  });

  it("受けた値を使い、載っていない名前は既定値の Off", () => {
    const parsed = heartbeatResponse.parse({ ...OLD_API_RESPONSE, feature_flags: [{ name: "notice.web_push", on: true }] });
    const flags = createFeatureFlagHolder();
    flags.accept(parsed.feature_flags);
    expect(flags.isOn("notice.web_push")).toBe(true);
    expect(flags.isOn("notice.slack")).toBe(false);
  });

  it("次の応答に値が無ければ、前に受けた値を捨てて既定値に戻す", () => {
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
