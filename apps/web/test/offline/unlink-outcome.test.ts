// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resumeActionOf, unlinkOutcomeOf } from "../../src/offline/unlink-outcome.ts";

// 詳細設計書の「処理の手順」の表の行ごと。最初の送信の応答と照合の応答は、同じ関数が判定する

describe("unlinkOutcomeOf", () => {
  it.each([
    [409, "state_mismatch"],
    [409, "version_mismatch"],
    [409, "login_delete_in_progress"],
    [409, "last_login"],
    [404, "not_found"],
  ])("%i %s は、存続の確認へ進み、応答の理由のコードを持つ", (status, reason) => {
    expect(unlinkOutcomeOf({ status, reason })).toEqual({ stage: "check_session", reason });
  });

  it.each([
    [409, "result_unknown"],
    [422, "idempotency_key_reused"],
  ])("%i %s は、存続の確認へ進み、理由を持たない", (status, reason) => {
    expect(unlinkOutcomeOf({ status, reason })).toEqual({ stage: "check_session", reason: null });
  });

  it.each([
    [401, "unauthorized"],
    [409, "in_progress"],
    [429, "too_many_requests"],
    [503, "unavailable"],
    [0, "network_error"],
    [0, "response_invalid"],
    [500, "state_mismatch"],
  ])("%i %s は、段を変えず、理由を持たない", (status, reason) => {
    expect(unlinkOutcomeOf({ status, reason })).toEqual({ stage: "sent", reason: null });
  });
});

describe("resumeActionOf", () => {
  it("存続の確認の段は、logins.delete を送らずに users.get から続ける", () => {
    expect(resumeActionOf({ stage: "check_session" })).toBe("check_session");
  });

  it("解除を送った段は、照合から続ける", () => {
    expect(resumeActionOf({ stage: "sent" })).toBe("resend_unlink");
  });
});
