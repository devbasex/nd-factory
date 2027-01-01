import { describe, expect, it } from "vitest";
import { settingChange } from "../src/rows/local/setting-proposals.ts";
import { refusedAskOf, SETTING_REFUSAL_CODES, settingRefusalOf } from "../src/setting-refusals.ts";

// `nd-settings` の断る文の表（issues/3877/design.md）

describe("断る文の表", () => {
  it("どの理由にも、断った理由と次にすることがある。表に無い理由でも、次にすることを返す", () => {
    for (const code of [...SETTING_REFUSAL_CODES, "some_new_reason"]) {
      const { reason, next } = settingRefusalOf(code);
      expect([reason.trim(), next.trim()], code).not.toContain("");
      // 次にすることは、頼むか、打つか、開くか、直すことを書く文にする
      expect(next, code).toMatch(/ください|使います|使えます/);
    }
    expect(settingRefusalOf("some_new_reason").reason).toContain("some_new_reason");
  });

  it("承認への回答とシークレットの値を読む頼みだけを、言い方によらず見分ける。今ある案の種類は当たらない", () => {
    for (const name of ["approve", "answer", "approval_answer"]) expect(refusedAskOf(name), name).toBe("approval_human_only");
    for (const name of ["get-secret", "show-secrets", "secret_value", "secret-read"]) expect(refusedAskOf(name), name).toBe("secret_value_unreadable");
    for (const name of ["show", "plan", "add-pc", ...settingChange.options.map((option) => option.shape.kind.value)]) expect(refusedAskOf(name), name).toBeNull();
  });
});
