import { describe, expect, it } from "vitest";
import { settingPlanResponse } from "../src/operations/machine-endpoint.ts";

// `nd-settings show` が読む今の設定の形（#2183。docs/nd-factory/detail/setting-plans.md の「今の設定」）

const secret = { holder: "user", name: "ACME_API_TOKEN", kind: "env", delivery: "ask", has_value: true };
const accepts = (over: object): boolean =>
  settingPlanResponse.safeParse({
    result: {
      result: "settings",
      settings: {
        session: { machine_id: "mch_01890a5d-ac96-774b-bcce-000000000001", conversation_id: null },
        account: { display_name: "acme-dev", locale: "ja", conversation_language: "ja", time_zone: "UTC", color_theme: "standard" },
        teams: [],
        projects: [],
        machines: [],
        plans: [],
        ...over,
      },
    },
    request_interval_seconds: 60,
  }).success;

describe("今の設定の形", () => {
  it("足した値の無い、前の版の API の応答も受ける", () => {
    expect(accepts({})).toBe(true);
  });

  it("シークレットに、値と説明の欄を足せない", () => {
    expect(accepts({ secrets: [secret] })).toBe(true);
    for (const extra of [{ value: "example-secret-value" }, { ciphertext: "ZXhhbXBsZQ" }, { description: "作業に使う" }]) expect(accepts({ secrets: [{ ...secret, ...extra }] }), Object.keys(extra)[0]).toBe(false);
  });
});
