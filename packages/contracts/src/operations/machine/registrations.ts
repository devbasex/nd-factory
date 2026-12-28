import { z } from "zod";
import { idOf } from "../../ids.ts";
import { keyStorage, machineOs } from "../../rows/local.ts";
import { ownedBy } from "../marks.ts";

const { self } = ownedBy("#619");

export const REGISTRATIONS_OPERATIONS = [
  self("machine", "machine.registrations.create", "write"),
  self("machine", "machine.registration_confirmations.create", "write"),
] as const;

// ---- コマンド 1 つの登録（#619） ----
// 登録コードを Bearer に載せ、端末キーで署名した proof を付ける（ath は登録コードの要約値）。token はまだ無い

// 見つけた: 登録コード・マシンの名前・OS・端末キー。登録済みのマシンは、そのマシンの ID を existing_machine_id に入れる
export const registrationClaimRequest = z.strictObject({
  name: z.string().min(1).max(64),
  os: machineOs,
  key_storage: keyStorage,
  registration_jwk: z.record(z.string(), z.unknown()),
  existing_machine_id: idOf("mch").optional(),
});
export type RegistrationClaimRequest = z.infer<typeof registrationClaimRequest>;
// 登録先のアカウントの表示の名前（端末に出す）と、更新になるか
export const registrationClaimResponse = z.strictObject({ account: z.string().max(32), update: z.boolean() });
export type RegistrationClaimResponse = z.infer<typeof registrationClaimResponse>;

// 確認: フロントの確認コード。null は端末で断った
export const registrationConfirmRequest = z.strictObject({ confirm_code: z.string().regex(/^\d{6}$/).nullable() });
export type RegistrationConfirmRequest = z.infer<typeof registrationConfirmRequest>;
// registered は新しい登録で、端末キーに結んだ token を返す。updated は登録済みのマシンの更新。declined は断った
export const registrationConfirmResponse = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("registered"), token: z.string().min(1) }),
  z.strictObject({ result: z.literal("updated") }),
  z.strictObject({ result: z.literal("declined") }),
]);
export type RegistrationConfirmResponse = z.infer<typeof registrationConfirmResponse>;
// 拒みの理由。registration_invalid はコードが無い・違う・別の端末キー、registration_closed は期限切れ・使用済み・閉じた、
// confirm_code_mismatch は確認コードの違い（attempts_left を添える）
export const REGISTRATION_REJECT_REASONS = ["registration_invalid", "registration_closed", "confirm_code_mismatch"] as const;
