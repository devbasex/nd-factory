import { z } from "zod";
import { awsSso } from "../../aws-sso.ts";
import { cloudName } from "../../cloud-federation.ts";
import { setupResult } from "../../cloud-setup-shapes.ts";
import { idOf } from "../../ids.ts";
import { refusedRefusal } from "../../refusal.ts";
import { sha256Hex } from "../../rows/common.ts";
import { authPublicKey, authUrl, authUserCode, sealedCode } from "../../rows/local.ts";
import { CLOUD_SETUP_TARGETS_MAX, cloudSetupCandidateChoice, cloudSetupCheck, cloudSetupChoice, cloudSetupFailure, cloudSetupMissing, cloudSetupStep, cloudSetupTarget, signedInAs } from "../../rows/local/cloud-setups.ts";
import { utcDateTime } from "../../values.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#4220");

export const CLOUD_SETUPS_OPERATIONS = [
  self("machine", "machine.cloud_setups.list", "write", { auditKeys: ["machine_id", "setup_ids"] }),
  // 段の知らせは定期の通信として記録しない。保存したことと断ったことは、いつも記録に残す
  self("machine", "machine.cloud_setup_reports.create", "write", { ...PERIODIC, auditKeys: ["project_id", "setup_id", "machine_id", "cloud"] }),
] as const;

// ---- クラウドの自動設定（#4167。docs/nd-factory/detail/secrets.md の「自動設定の PC の経路」） ----

const setup_id = idOf("cst");

export const cloudSetupsRequest = z.strictObject({});
// 終わったと知らせるまで、同じ指示を渡し続ける。nd ランタイムは、もう始めた指示を読み飛ばす
const cloudSetupOrder = z.discriminatedUnion("kind", [
  // コンテナを用意してログインを始める。issuer と subject は、準備のスクリプトに埋める値。expires_at を過ぎたら、nd ランタイムが自分で片付ける
  z.strictObject({ setup_id, kind: z.literal("start"), cloud: cloudName, portal: awsSso.nullable(), issuer: z.string().min(1), subject: z.string().min(1), expires_at: utcDateTime }),
  // 貼り付けたコードを CLI に渡す
  z.strictObject({ setup_id, kind: z.literal("code"), sealed: sealedCode }),
  // 選んだ対象を調べる
  z.strictObject({ setup_id, kind: z.literal("check"), target: cloudSetupChoice }),
  // 人が確かめた内容で実行する。candidate が null なら新しく作る
  z.strictObject({ setup_id, kind: z.literal("apply"), seen: sha256Hex, candidate: cloudSetupCandidateChoice.nullable() }),
  // 取り消された。止めて片付ける
  z.strictObject({ setup_id, kind: z.literal("stop") }),
]);
export type CloudSetupOrder = z.infer<typeof cloudSetupOrder>;
export const cloudSetupsResponse = z.strictObject({ setups: z.array(cloudSetupOrder), request_interval_seconds: requestIntervalSeconds });

// 準備 1 つの知らせ 1 件。CLI の出力と認証を入れる欄は、形の上で持たない
export const cloudSetupReportRequest = z.discriminatedUnion("kind", [
  // preparing はコンテナと CLI を用意している、received は暗号文を受け取った（サーバーは暗号文を消す）、stopped は取り消しを受けて片付け終えた
  z.strictObject({ setup_id, kind: z.enum(["preparing", "received", "stopped"]) }),
  // ログインの URL を出した。コードを貼り付けるログインは公開鍵を、ページで照らすログインはコードを添える
  z.strictObject({ setup_id, kind: z.literal("waiting"), url: authUrl, user_code: authUserCode.nullable(), public_key: authPublicKey.nullable() }),
  // ログインが済み、人が対象を選ぶ
  z.strictObject({ setup_id, kind: z.literal("choosing"), signed_in_as: signedInAs.nullable(), targets: z.array(cloudSetupTarget).min(1).max(CLOUD_SETUP_TARGETS_MAX), remaining_targets: z.int().nonnegative().optional() }),
  // 調べた。人が内容を確かめる。内容の番号はサーバーが付ける
  z.strictObject({ setup_id, kind: z.literal("checked"), signed_in_as: signedInAs.nullable(), check: cloudSetupCheck.omit({ revision: true }).extend({ seen: sha256Hex }) }),
  // 実行の段が進んだ
  z.strictObject({ setup_id, kind: z.literal("step"), step: cloudSetupStep }),
  // missing_permissions は、権限が足りないときに、足りない権限の名前を読めたときだけ添える
  z.strictObject({ setup_id, kind: z.literal("failed"), problem: cloudSetupFailure, missing_permissions: cloudSetupMissing.optional() }),
  // 実行の結果。満たさない条件があれば、サーバーは保存せずに断る
  z.strictObject({ setup_id, kind: z.literal("result"), result: setupResult }),
]);
export type CloudSetupReport = z.infer<typeof cloudSetupReportRequest>;
export const cloudSetupReportResponse = z.strictObject({ result: z.union([z.literal("recorded"), refusedRefusal]), request_interval_seconds: requestIntervalSeconds });
