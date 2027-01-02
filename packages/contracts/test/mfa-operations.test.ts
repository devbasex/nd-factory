import { describe, expect, it } from "vitest";
import type { OperationDef } from "../src/operation.ts";
import { MFA_PHONE_OPERATIONS } from "../src/rows/mfa.ts";
import { HIDDEN_FROM_DELEGATION, OPERATIONS } from "../src/operations/index.ts";

// 多要素認証の操作の印（docs/nd-factory/mfa.md の「求める操作」「API」）

const ALL: readonly OperationDef[] = OPERATIONS;
const MFA = ALL.filter(({ name }) => name.startsWith("mfa_"));

describe("追加認証の印", () => {
  it("操作の表の全件のうち、印の付く操作は決めた一覧と同じ", () => {
    expect(ALL.filter(({ stepUp }) => stepUp).map(({ name }) => name).toSorted()).toEqual(["mfa_methods.delete", "mfa_recovery_codes.create", "secret_values.get"]);
  });

  it.each(MFA.map((op) => [op.name, op] as const))("%s は、本人のログインだけが、つないだタブの外から呼べる", (_name, op) => {
    expect(op).toMatchObject({ humanOnly: "always", missionClosed: { when: "always" }, closedInTab: true });
  });

  it("スマートフォンで確かめる依頼を出せるのは、印の付いた操作と手段の追加だけ", () => {
    expect([...MFA_PHONE_OPERATIONS].toSorted()).toEqual(["mfa_methods.create", ...ALL.filter(({ stepUp }) => stepUp).map(({ name }) => name)].toSorted());
  });

  it("手段と依頼の一覧は、委任には在ることも見せない", () => {
    expect(HIDDEN_FROM_DELEGATION).toEqual(expect.arrayContaining(["mfa_methods.list", "mfa_phone_requests.list"]));
  });
});

describe("記録と冪等の結果に残さない値", () => {
  it("コードとパスキーの応答は指紋に入れず、控えのコードと認証アプリのキーは 1 回だけ返す", () => {
    expect(Object.fromEntries(MFA.flatMap(({ name, secretFields, onceOnly }) => (secretFields.length + onceOnly.length === 0 ? [] : [[name, [...secretFields, ...onceOnly]]])))).toEqual({
      "mfa_challenges.create": ["item.otpauth_uri"],
      "mfa_methods.create": ["response_json", "code", "item.recovery_codes"],
      "mfa_recovery_codes.create": ["item.recovery_codes"],
      "mfa_confirmations.create": ["response_json", "code"],
      "mfa_recoveries.create": ["code"],
      "mfa_phone_requests.create": ["item.number"],
      "mfa_phone_answers.create": ["number", "response_json"],
    });
  });
});
