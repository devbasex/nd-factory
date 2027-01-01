import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import type { ReasonDef } from "../reasons.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { MFA_RECENT_CHANGES_MAX, MFA_RECOVERY_CODES, mfaChange, mfaMethodKind, mfaMethodName } from "../rows/mfa.ts";
import { at } from "./fields.ts";
import { CLOSED_IN_TAB, IDEMPOTENT, missionClosed, ownedBy, STEP_UP } from "./marks.ts";
import { list, one, uuid } from "./samples.ts";

// F1: 多要素認証と追加認証（docs/nd-factory/mfa.md の「API」）。どの操作も本人のログインだけが呼べ、委任・ミッションの証明・手元の Chrome のつないだタブからは断る。
// どの操作も、フィーチャートグル mfa が Off の間は 404 feature_disabled で断る。
// 6 桁のコード・控えのコード・認証アプリのキー・パスキーの応答は、操作の記録にも冪等の結果にも残さない（secretFields・onceOnly）
const { human, humanRead } = ownedBy("#3499");

const SELF = { ...missionClosed("/me?item=mfa"), ...CLOSED_IN_TAB };
const SECRET = { ...IDEMPOTENT, secretInput: true };
const reasons = [FEATURE_DISABLED];
// 使い回しか期限切れかは教えない。どちらも、権限を失ったことを示さない
const CODE_INVALID = { code: "code_invalid", status: 403, when: "always", ground: "identity", keepsAccess: true } as const satisfies ReasonDef;
const CODE_LOCKED = { code: "code_locked", status: 403, when: "always", ground: "identity", keepsAccess: true } as const satisfies ReasonDef;
const STEP_UP_REQUIRED = { code: "step_up_required", status: 403, when: "always", ground: "identity", keepsAccess: true } as const satisfies ReasonDef;
// AI が同じサインインの Chrome を使っている間は、手段の追加・追加認証・控えのコードの使用を断る
const BROWSER_CONNECTED = { code: "browser_connected", status: 403, when: "always", ground: "identity", keepsAccess: true } as const satisfies ReasonDef;
const NOT_REGISTERED = { code: "mfa_not_registered", status: 403, when: "always", ground: "identity", keepsAccess: true } as const satisfies ReasonDef;
// 1 人が持てる手段の数の上限（rows/mfa.ts の MFA_METHOD_LIMITS）
const METHOD_LIMIT = { code: "mfa_method_limit", status: 409, when: "always", ground: "capacity" } as const satisfies ReasonDef;

const method = z.strictObject({
  method_id: idOf("mfa"),
  kind: mfaMethodKind,
  name: mfaMethodName,
  created_at: at,
  last_used_at: at.nullable(),
  // 今のホスト名で使えるか。前の URL で登録したパスキーは false
  usable: z.boolean(),
});
type Method = z.infer<typeof method>;

const totpCode = z.string().regex(/^\d{6}$/);
// 控えのコード（英数字 16 文字）。返すときも受けるときも、区切りを入れない
const recoveryCode = z.string().regex(/^[A-Z0-9]{16}$/);
const recoveryCodes = z.array(recoveryCode).length(MFA_RECOVERY_CODES).nullable();
// パスキーの問いと答え。ブラウザーの API と受け渡す JSON の文字列で、中の形は WebAuthn の仕様とその部品が決める
const passkeyJson = z.string().min(2).max(16_384);
const idempotency_key = uuidValue;

const PASSKEY: Method = { method_id: `mfa_${uuid(0xfa01)}`, kind: "passkey", name: "Mac の Chrome", created_at: "2026-01-01T00:00:00.000Z", last_used_at: "2026-01-03T00:00:00.000Z", usable: true };
const TOTP: Method = { method_id: `mfa_${uuid(0xfa02)}`, kind: "totp", name: "認証アプリ", created_at: "2026-01-02T00:00:00.000Z", last_used_at: null, usable: true };
const CHALLENGE = `mfc_${uuid(0xfa11)}`;
const CODES = Array.from({ length: MFA_RECOVERY_CODES }, (_, n) => `EXAMPLECODE${String(n).padStart(5, "0")}`);
const UNTIL = "2026-01-03T02:00:00.000Z";

const summary = z.strictObject({
  methods: z.array(method),
  recovery_codes_left: z.int().min(0).max(MFA_RECOVERY_CODES),
  // 追加認証を求めずに重要な操作を行える期限。確かめていなければ null
  confirmed_until: at.nullable(),
  // ほかのサインインで起きた直近の変更（新しい順）。フロントの帯に出す
  recent_changes: z.array(z.strictObject({ at, change: mfaChange })).max(MFA_RECENT_CHANGES_MAX),
});

// 手段の一覧は、委任には在ることも見せない
export const MFA_HIDDEN_FROM_DELEGATION = ["mfa_methods.list"] as const;

export const MFA_OPERATIONS = [
  // 本人の多要素認証の全体を 1 行で返す
  humanRead("mfa_methods.list", ["F1"], "users.get", SELF, {
    item: z.strictObject({}),
    result: okList(summary),
    reasons,
    examples: { normal: [list([{ methods: [PASSKEY, TOTP], recovery_codes_left: 8, confirmed_until: UNTIL, recent_changes: [] }])], edge: [list([{ methods: [], recovery_codes_left: 0, confirmed_until: null, recent_changes: [] }]), list([{ methods: [{ ...PASSKEY, usable: false }], recovery_codes_left: 3, confirmed_until: null, recent_changes: [{ at: "2026-01-02T00:00:00.000Z", change: { kind: "method_added" as const, method: { kind: TOTP.kind, name: TOTP.name } } }, { at: "2026-01-01T12:00:00.000Z", change: { kind: "codes_locked" as const, locked_until: null } }] }])] },
  }),
  // 登録か確認の問いを作る。登録の問いは、手段が 1 つも無い・控えのコードを使った後の登録し直しの途中・確認済みのどれかのときだけ作れる
  human("mfa_challenges.create", ["F1"], "users.get", { ...SELF, ...IDEMPOTENT }, {
    item: z.strictObject({ purpose: z.enum(["register_passkey", "register_totp", "confirm_passkey"]), idempotency_key }),
    sameTarget: ["purpose"],
    onceOnly: ["item.otpauth_uri"],
    result: okItem(
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("passkey"), challenge_id: idOf("mfc"), expires_at: at, options_json: passkeyJson }),
        // otpauth_uri は QR コードにする URI で、1 回だけ返す。手で入れるキーも、この URI の secret から取る
        z.strictObject({ kind: z.literal("totp"), challenge_id: idOf("mfc"), expires_at: at, otpauth_uri: z.string().regex(/^otpauth:\/\/totp\//).nullable() }),
      ]),
    ),
    reasons: [...reasons, BROWSER_CONNECTED, STEP_UP_REQUIRED, NOT_REGISTERED, METHOD_LIMIT],
    examples: {
      normal: [one({ kind: "passkey" as const, challenge_id: CHALLENGE, expires_at: "2026-01-03T00:05:00.000Z", options_json: JSON.stringify({ challenge: "EXAMPLE-challenge" }) })],
      edge: [one({ kind: "totp" as const, challenge_id: CHALLENGE, expires_at: "2026-01-03T00:10:00.000Z", otpauth_uri: "otpauth://totp/nd-factory?secret=EXAMPLE" })],
    },
  }),
  // 答えを確かめて手段を足す。recovery_codes は、最初の登録と登録し直しのときだけ、1 回だけ返す
  human("mfa_methods.create", ["F1"], "users.get", { ...SELF, ...SECRET }, {
    item: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("passkey"), challenge_id: idOf("mfc"), name: mfaMethodName, response_json: passkeyJson, idempotency_key }),
      z.strictObject({ kind: z.literal("totp"), challenge_id: idOf("mfc"), name: mfaMethodName, code: totpCode, idempotency_key }),
    ]),
    sameTarget: ["challenge_id"],
    secretFields: ["response_json", "code"],
    onceOnly: ["item.recovery_codes"],
    result: okItem(z.strictObject({ ...method.shape, recovery_codes: recoveryCodes })),
    reasons: [...reasons, BROWSER_CONNECTED, STEP_UP_REQUIRED, CODE_INVALID, CODE_LOCKED, METHOD_LIMIT],
    examples: { normal: [one({ ...PASSKEY, recovery_codes: CODES })], edge: [one({ ...TOTP, recovery_codes: null })] },
  }),
  human("mfa_methods.update", ["F1"], "users.get", SELF, {
    item: z.strictObject({ method_id: idOf("mfa"), name: mfaMethodName }),
    sameTarget: ["method_id"],
    result: okItem(method),
    reasons,
    examples: { normal: [one({ ...PASSKEY, name: "仕事用の Mac" })], edge: [] },
  }),
  human("mfa_methods.delete", ["F1"], "users.get", { ...SELF, ...STEP_UP }, {
    item: z.strictObject({ method_id: idOf("mfa") }),
    sameTarget: ["method_id"],
    result: okItem(z.strictObject({ method_id: idOf("mfa") })),
    reasons,
    examples: { normal: [one({ method_id: PASSKEY.method_id })], edge: [] },
  }),
  // 作り直すと、前の控えのコードは使えなくなる
  human("mfa_recovery_codes.create", ["F1"], "users.get", { ...SELF, ...STEP_UP, ...IDEMPOTENT }, {
    item: z.strictObject({ idempotency_key }),
    sameTarget: "item",
    onceOnly: ["item.recovery_codes"],
    result: okItem(z.strictObject({ recovery_codes: recoveryCodes })),
    // 判定を通した後に、ほかのブラウザーが手段を登録し直した
    reasons: [...reasons, STEP_UP_REQUIRED],
    examples: { normal: [one({ recovery_codes: CODES })], edge: [one({ recovery_codes: null })] },
  }),
  // パスキーの答えか 6 桁のコードを確かめ、このサインインを確認済みにする
  human("mfa_confirmations.create", ["F1"], "users.get", { ...SELF, ...SECRET }, {
    item: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("passkey"), challenge_id: idOf("mfc"), response_json: passkeyJson, idempotency_key }),
      z.strictObject({ kind: z.literal("totp"), code: totpCode, idempotency_key }),
    ]),
    sameTarget: ["kind"],
    secretFields: ["response_json", "code"],
    result: okItem(z.strictObject({ confirmed_until: at })),
    reasons: [...reasons, BROWSER_CONNECTED, CODE_INVALID, CODE_LOCKED],
    examples: { normal: [one({ confirmed_until: UNTIL })], edge: [] },
  }),
  // 控えのコードを 1 つ使い、手段を登録し直せるようにする。重要な操作は通さない
  human("mfa_recoveries.create", ["F1"], "users.get", { ...SELF, ...SECRET }, {
    item: z.strictObject({ code: recoveryCode, idempotency_key }),
    sameTarget: "item",
    secretFields: ["code"],
    result: okItem(z.strictObject({ expires_at: at })),
    reasons: [...reasons, BROWSER_CONNECTED, CODE_INVALID],
    examples: { normal: [one({ expires_at: "2026-01-03T00:15:00.000Z" })], edge: [] },
  }),
] as const;
