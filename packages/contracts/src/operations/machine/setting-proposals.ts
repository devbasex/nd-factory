// 設定の案の、マシンの経路の形。ファイルの名前に plan を使わない（理由は ../setting-proposals.ts の先頭と同じ）
import { z } from "zod";
import { idOf } from "../../ids.ts";
import { ndfAccountName, ndfAuthKind, ndfAuthState, wrapperId } from "../../rows/local.ts";
import { proposedSettingChange, SETTING_PLAN_CHANGES_MAX, settingPlanChange } from "../../rows/local/setting-proposals.ts";
import { secretDelivery, secretKind, secretName } from "../../rows/secrets.ts";
import { colorTheme, conversationLanguage, githubRepo, timeZone } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#1598");

export const SETTING_PROPOSALS_OPERATIONS = [
  // セッションが、今の設定を読むか（ミッションのセッションだけ）、AI が書いた設定の案を出す。どのセッションのどの案かだけを操作の記録に残し、中身は残さない
  self("machine", "machine.setting_plans.create", "write", { auditKeys: ["machine_id", "session_id", "plan_id"] }),
] as const;

// ---- 設定の案（#1598。docs/nd-factory/detail/api.md の「設定の案」） ----

// ミッションのセッションか開発のセッションが出す案。changes が空なら、今の設定を読むだけ（ミッションのセッションだけ）
export const settingPlanRequest = z.strictObject({ session_id: idOf("ses"), changes: z.array(proposedSettingChange).max(SETTING_PLAN_CHANGES_MAX) });
export type SettingPlanRequest = z.infer<typeof settingPlanRequest>;
// 今の設定。持ち主本人が見られるものだけ。plans は、このセッションの期限の内の案と、変更ごとの状態（新しい順）
// 省ける項目は、機能 current_settings を知らせた nd ランタイムにだけ載せる値で、載せるときはどれも載せる（ミッションシナリオの手順書が使う。#2183）。
// 前の版の API の応答を新しい nd ランタイムが読めるよう、必須にしない。シークレットは値も説明も持たない
const heldSecret = { name: secretName, kind: secretKind, delivery: secretDelivery, has_value: z.boolean() };
const currentSettings = z.strictObject({
  // ndf-home のリポジトリを登録してあるか
  ndf_home: z.boolean().optional(),
  // 通知先を 1 つ以上登録してあるか
  has_notification_target: z.boolean().optional(),
  // 読んだセッションが動いているマシンと、人が話す今の会話（まだ届いていなければ null）。会話へ戻るリンクに使う
  session: z.strictObject({ machine_id: idOf("mch"), conversation_id: wrapperId.nullable() }),
  account: z.strictObject({ display_name: z.string(), locale: z.enum(["ja", "en"]), conversation_language: conversationLanguage, time_zone: timeZone, color_theme: colorTheme }),
  teams: z.array(z.strictObject({ team_id: idOf("team"), name: z.string(), my_role: z.enum(["owner", "member"]) })),
  projects: z.array(
    z.strictObject({
      project_id: idOf("prj"),
      team_id: idOf("team"),
      name: z.string(),
      repositories: z.array(z.strictObject({ github_repo: githubRepo, primary: z.boolean() })).optional(),
      // 共有文書の置き場のリポジトリ。決めていなければ null
      shared_documents: githubRepo.nullable().optional(),
      // 本人の PC で動いているセッション。名前を付ける前の行なら name は null
      sessions: z.array(z.strictObject({ session_id: idOf("ses"), machine_id: idOf("mch"), name: z.string().nullable() })).optional(),
    }),
  ),
  machines: z.array(
    z.strictObject({
      machine_id: idOf("mch"),
      name: z.string(),
      enabled_team_ids: z.array(idOf("team")),
      container: z.int().nullable(),
      machine: z.int().nullable(),
      // NDF の認証の状態。PC がまだ知らせていなければ null。name は Claude アカウントの名前
      ndf_auths: z.array(z.strictObject({ kind: ndfAuthKind, name: ndfAccountName.nullable(), state: ndfAuthState })).nullable().optional(),
    }),
  ),
  secrets: z
    .array(
      z.discriminatedUnion("holder", [
        z.strictObject({ holder: z.literal("user"), ...heldSecret }),
        z.strictObject({ holder: z.literal("team"), team_id: idOf("team"), ...heldSecret }),
        z.strictObject({ holder: z.literal("project"), project_id: idOf("prj"), ...heldSecret }),
      ]),
    )
    .optional(),
  plans: z.array(z.strictObject({ plan_id: idOf("spl"), direct: z.boolean(), changes: z.array(z.strictObject({ kind: z.string(), state: settingPlanChange.shape.state })) })),
});
export type CurrentSettings = z.infer<typeof currentSettings>;
// planned は案を残した（フロントでの確定を待つ）。refused の reason は断った理由（not_mission・starts_directly・
// not_in_development・not_own_project と、変更ごとの操作の理由）で、index は断った変更の番号（案の全体なら null）
export const settingPlanResponse = z.strictObject({
  result: z.discriminatedUnion("result", [
    z.strictObject({ result: z.literal("settings"), settings: currentSettings }),
    z.strictObject({ result: z.literal("planned"), plan_id: idOf("spl") }),
    z.strictObject({ result: z.literal("refused"), reason: z.string().regex(/^[a-z_]{1,64}$/), index: z.int().min(0).nullable() }),
  ]),
  request_interval_seconds: requestIntervalSeconds,
});
export type SettingPlanOutcome = z.infer<typeof settingPlanResponse>["result"];
