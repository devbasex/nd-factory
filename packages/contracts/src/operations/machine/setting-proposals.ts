// 設定の案の、マシンの経路の形。ファイルの名前に plan を使わない（理由は ../setting-proposals.ts の先頭と同じ）
import { z } from "zod";
import { docBranch, docPaths } from "../../document-outline.ts";
import { idOf } from "../../ids.ts";
import { ndfAccountName, ndfAuthKind, ndfAuthState, wrapperId } from "../../rows/local.ts";
import { uuid } from "../../rows/common.ts";
import { changedSetting, changedSettingValue } from "../../rows/local/setting-changes.ts";
import { requestedSettingChange, SETTING_PLAN_CHANGES_MAX, settingPlanChange } from "../../rows/local/setting-proposals.ts";
import { secretDelivery, secretKind, secretName } from "../../rows/secrets.ts";
import { seatRole } from "../../rows/teams.ts";
import { colorTheme, conversationLanguage, githubRepo, timeZone } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#1598");

export const SETTING_PROPOSALS_OPERATIONS = [
  // セッションが、今の設定を読むか、AI が書いた設定の案を出す。どのセッションのどの案かだけを操作の記録に残し、中身は残さない
  self("machine", "machine.setting_plans.create", "write", { auditKeys: ["machine_id", "session_id", "plan_id"] }),
] as const;

// ---- 設定の案（#1598。docs/nd-factory/detail/setting-plans.md の「設定の案」） ----

// 依頼を出した会話の役。会話の申告は使わず、nd ランタイムが決める。見分けられなければ other
const settingCallerRole = z.enum(["organizer", "butler", "other"]);
// ミッションのセッションか開発のセッションが出す案。changes が空なら、今の設定を読むだけ。nd ランタイムは、トグル session_settings が On のときだけ role を載せる。無い要求は other と同じに扱う。
// トグルが On の開発のセッションで、案を出せるのは organizer と butler だけである
// mode は、読む・変える（すぐ変えるか案にするかは API が決める）・いつも案にする・前の値へ戻す。無い要求は、changes が空なら read、ほかは plan と同じに扱う。
// request_id は change と revert の依頼の ID で、同じものが 2 回届いても 1 回だけ変える。change_id は revert が戻す変更
const settingRequestMode = z.enum(["read", "change", "plan", "revert"]);
type RequestParts = { readonly mode?: z.infer<typeof settingRequestMode> | undefined; readonly request_id?: string | undefined; readonly change_id?: string | undefined; readonly changes: readonly { readonly kind: string }[] };
/** mode ごとに要る項目がそろい、要らない項目が無いか */
function isWellFormed({ mode, request_id, change_id, changes }: RequestParts): boolean {
  if ((change_id !== undefined) !== (mode === "revert")) return false;
  if ((mode === "change" || mode === "revert") && request_id === undefined) return false;
  if (mode === undefined) return changes.every(({ kind }) => kind !== "project_rename");
  return changes.length > 0 === (mode === "change" || mode === "plan");
}
export const settingPlanRequest = z
  .strictObject({
    session_id: idOf("ses"),
    changes: z.array(requestedSettingChange).max(SETTING_PLAN_CHANGES_MAX),
    role: settingCallerRole.optional(),
    mode: settingRequestMode.optional(),
    request_id: uuid.optional(),
    change_id: idOf("scg").optional(),
  })
  .refine(isWellFormed, "mode に要る項目が無いか、要らない項目があります");
export type SettingPlanRequest = z.infer<typeof settingPlanRequest>;
// 今の設定。持ち主本人が見られるものだけ。plans は、このセッションの期限の内の案と、変更ごとの状態（新しい順）
// 省ける項目は、機能 current_settings を知らせた nd ランタイムにだけ載せる値で、載せるときはどれも載せる（ミッションシナリオの手順書が使う。#2183）。
// 前の版の API の応答を新しい nd ランタイムが読めるよう、必須にしない。シークレットは値も説明も持たない
const heldSecret = { name: secretName, kind: secretKind, delivery: secretDelivery, has_value: z.boolean() };
// このセッションの期限の内の案
const sessionPlans = z.array(z.strictObject({ plan_id: idOf("spl"), direct: z.boolean(), changes: z.array(z.strictObject({ kind: z.string(), state: settingPlanChange.shape.state })) }));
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
  plans: sessionPlans,
});
export type CurrentSettings = z.infer<typeof currentSettings>;
// 開発のセッションが読む、自分のプロジェクトの設定（issues/3877/design.md の「読めるもの」）。ほかのプロジェクトは、名前も件数も持たない。シークレットは値も用途も、ほかに渡しているプロジェクトも持たない
const projectSettings = z.strictObject({
  session: currentSettings.shape.session,
  project: z.strictObject({
    project_id: idOf("prj"),
    name: z.string(),
    team: z.strictObject({ team_id: idOf("team"), name: z.string(), my_role: seatRole }),
    repositories: z.array(z.strictObject({ github_repo: githubRepo, primary: z.boolean(), doc_branch: docBranch, doc_paths: docPaths })),
    // 共有文書の置き場のリポジトリ。決めていなければ null
    shared_documents: githubRepo.nullable(),
    // クラウドの連携を決めてあるか
    cloud_federation: z.strictObject({ aws: z.boolean(), gcp: z.boolean() }),
  }),
  secrets: z.array(z.strictObject({ holder: z.enum(["user", "project", "team"]), ...heldSecret })),
  plans: sessionPlans,
});
export type ProjectSettings = z.infer<typeof projectSettings>;
// changed は確認なしで変えたか戻した（mode が change か revert の要求だけに返す）。plan_id は、残りの変更を入れた案。
// planned は案を残した（フロントでの確定を待つ）。refused の reason は断った理由（not_mission・starts_directly・
// not_in_development・not_own_project・role_read_only・outside_project・not_in_mission と、変更ごとの操作の理由）で、index は断った変更の番号（案の全体なら null）
export const settingPlanResponse = z.strictObject({
  result: z.discriminatedUnion("result", [
    z.strictObject({ result: z.literal("settings"), settings: currentSettings }),
    // 使える機能 session_settings を知らせた nd ランタイムにだけ返す。前の版は、この形を読めない
    z.strictObject({ result: z.literal("project_settings"), settings: projectSettings }),
    z.strictObject({ result: z.literal("planned"), plan_id: idOf("spl") }),
    z.strictObject({ result: z.literal("changed"), changed: z.array(z.strictObject({ change_id: idOf("scg"), setting: changedSetting })).min(1), plan_id: idOf("spl").optional() }),
    // current は、後の変更を消さないために戻しを断ったときの、今の値
    z.strictObject({ result: z.literal("refused"), reason: z.string().regex(/^[a-z_]{1,64}$/), index: z.int().min(0).nullable(), current: changedSettingValue.optional() }),
  ]),
  request_interval_seconds: requestIntervalSeconds,
});
export type SettingPlanOutcome = z.infer<typeof settingPlanResponse>["result"];
