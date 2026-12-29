import { z } from "zod";
import { flagName } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import { utcDateTime } from "../values.ts";
import { expireAfterDays, expireAt, overwriteRow, ROW_KEEP_DAYS, versionlessRow, type RowKey } from "./common.ts";

// db-saas の行（docs/nd-factory/detail/saas-admin.md の「db-saas の行」）。環境ごとのフィーチャートグルの値と SaaS オーナーと開発者モードを置く。
// フラグの値はどれも 1 つの区切り FLAGS に置き、API の提供者が 1 回の強整合の読みで全部を引く

export const FLAGS_PK = "FLAGS";

// 全体の値（FLAGS / GLOBAL#<名前>）。上書き。その環境のすべての利用者への On か Off
export const globalFlagRow = overwriteRow(1, { name: flagName, on: z.boolean(), updated_at: utcDateTime });
export type GlobalFlagRow = z.infer<typeof globalFlagRow>;
export const globalFlagKey = (row: GlobalFlagRow): RowKey => ({ pk: FLAGS_PK, sk: `GLOBAL#${row.name}` });

// 利用者の値（FLAGS / USER#<利用者>#<名前>）。上書き。その利用者だけの On か Off。チームの段の行は作らない
export const userFlagRow = overwriteRow(1, { name: flagName, user_id: idOf("usr"), on: z.boolean(), updated_at: utcDateTime });
export type UserFlagRow = z.infer<typeof userFlagRow>;
export const userFlagKey = (row: UserFlagRow): RowKey => ({ pk: FLAGS_PK, sk: `USER#${row.user_id}#${row.name}` });

// 新しく足した行で、前の版の行が無いため旧形式の補いを持たない
export const globalFlagCodec = rowCodec({ latest: { version: 1, schema: globalFlagRow }, writeVersion: 1, keyOf: globalFlagKey });
export const userFlagCodec = rowCodec({ latest: { version: 1, schema: userFlagRow }, writeVersion: 1, keyOf: userFlagKey });

// 通知のトグルの導入を終えた印（FLAGS / MARK#notice）。既定値が Off だった版の、導入の時の移行が書いた行。今は読み書きしない。
// 前の版から動いている環境に残っているので、表の移しがこの行を種類の分からない行として拒まないように、形だけを持つ
export const noticeFlagMarkRow = versionlessRow(1, { introduced_at: utcDateTime });
export type NoticeFlagMarkRow = z.infer<typeof noticeFlagMarkRow>;
export const noticeFlagMarkKey = (_row?: NoticeFlagMarkRow): RowKey => ({ pk: FLAGS_PK, sk: "MARK#notice" });
export const noticeFlagMarkCodec = rowCodec({ latest: { version: 1, schema: noticeFlagMarkRow }, writeVersion: 1, keyOf: noticeFlagMarkKey });

// 前に永久にアーカイブしたプロジェクトへ、削除待ちの行を足し終えた印（MIGRATIONS / MARK#archived_projects）。表の移しの関数が 1 回だけ作る。
// フラグの区切り FLAGS は API が要求ごとに読むので、そこには置かない
export const archivedProjectsMarkRow = versionlessRow(1, { marked_at: utcDateTime });
export type ArchivedProjectsMarkRow = z.infer<typeof archivedProjectsMarkRow>;
export const archivedProjectsMarkKey = (_row?: ArchivedProjectsMarkRow): RowKey => ({ pk: "MIGRATIONS", sk: "MARK#archived_projects" });
export const archivedProjectsMarkCodec = rowCodec({ latest: { version: 1, schema: archivedProjectsMarkRow }, writeVersion: 1, keyOf: archivedProjectsMarkKey });

// SaaS オーナーの行はどれも 1 つの区切り OWNERS に置き、一覧を 1 回の強整合の読みで引く
export const OWNERS_PK = "OWNERS";
export const SAAS_OWNER_MARK_SK = "MARK";

// 「SaaS オーナーを付けた」印（OWNERS / MARK）。上書き。最初の SaaS オーナーを付けるときに「まだ無い」を条件に 1 回だけ作り、
// 足す・外すたびに版を条件に owners を変える。並んだ足し・外しはこの行の版で取り合い、数えた後に 0 人になることが無い
export const saasOwnerMarkRow = overwriteRow(1, { owners: z.int().min(0), assigned_at: utcDateTime });
export type SaasOwnerMarkRow = z.infer<typeof saasOwnerMarkRow>;
export const saasOwnerMarkKey = (_row: SaasOwnerMarkRow): RowKey => ({ pk: OWNERS_PK, sk: SAAS_OWNER_MARK_SK });

// SaaS オーナー（OWNERS / OWNER#<利用者>）。作ると消すだけ。利用者の行には写さない
export const saasOwnerRow = versionlessRow(1, { user_id: idOf("usr"), added_at: utcDateTime });
export type SaasOwnerRow = z.infer<typeof saasOwnerRow>;
export const saasOwnerKey = (row: Pick<SaasOwnerRow, "user_id">): RowKey => ({ pk: OWNERS_PK, sk: `OWNER#${row.user_id}` });

export const saasOwnerMarkCodec = rowCodec({ latest: { version: 1, schema: saasOwnerMarkRow }, writeVersion: 1, keyOf: saasOwnerMarkKey });
export const saasOwnerCodec = rowCodec({ latest: { version: 1, schema: saasOwnerRow }, writeVersion: 1, keyOf: saasOwnerKey });

// 開発者モード（USER#<利用者> / DEVELOPER#<プロジェクト>。docs/nd-factory/local-browser.md の「開発者モード」）。行があれば入っている。入れると作り、切ると消す。
// 利用者の区切りに置き、本人の分だけを 1 回の強整合の読みで引く
export const DEVELOPER_MODE_SK_PREFIX = "DEVELOPER#";
export const developerModePk = (userId: string): string => `USER#${userId}`;
export const developerModeRow = versionlessRow(1, { user_id: idOf("usr"), project_id: idOf("prj"), added_at: utcDateTime });
export type DeveloperModeRow = z.infer<typeof developerModeRow>;
export const developerModeKey = (row: Pick<DeveloperModeRow, "user_id" | "project_id">): RowKey => ({ pk: developerModePk(row.user_id), sk: `${DEVELOPER_MODE_SK_PREFIX}${row.project_id}` });
export const developerModeCodec = rowCodec({ latest: { version: 1, schema: developerModeRow }, writeVersion: 1, keyOf: developerModeKey });

// 機能の使われ方の、日ごとの数（USAGE / DAY#<UTC の年月日>。docs/nd-factory/feature-usage.md）。操作の記録から 1 日 1 回数えて作り、書き換えない。
// 使った人は数だけを持ち、利用者・チーム・プロジェクトの ID を持たない。数えた日に出ていた操作とトグルは、使われなくても 0 で持つ（行に無い名前は、まだ出ていないか Off）
export const USAGE_PK = "USAGE";
export const usageCount = z.strictObject({ name: z.string().min(1).max(100), uses: z.int().min(0), people: z.int().min(0) });
export type UsageCount = z.infer<typeof usageCount>;
export const usageDayRow = versionlessRow(1, {
  day: z.iso.date(),
  operations: z.array(usageCount),
  flags: z.array(usageCount),
  counted_at: utcDateTime,
  // usageDayExpireAt の値。期限を付ける前の版が書いた行には無い
  expire_at: expireAt.optional(),
});
export type UsageDayRow = z.infer<typeof usageDayRow>;
// 日ごとの行は、数えて書いてから ROW_KEEP_DAYS 日で消える
export const usageDayExpireAt = (row: Pick<UsageDayRow, "counted_at">): number => expireAfterDays(row.counted_at, ROW_KEEP_DAYS);
export const usageDayKey = (row: Pick<UsageDayRow, "day">): RowKey => ({ pk: USAGE_PK, sk: `DAY#${row.day}` });
export const usageDayCodec = rowCodec({ latest: { version: 1, schema: usageDayRow }, writeVersion: 1, keyOf: usageDayKey });

// 機能（操作かトグル）の使われ方の判定（docs/nd-factory/feature-usage.md の「使われ方の少ない機能」）。
// low 使われ方が少ない・used 使われている・recent 出てから、判定に使う日数がたっていない・not_judged もともとめったに使わない操作などで判定しない
export const usageStatus = z.enum(["low", "used", "recent", "not_judged"]);
export type UsageStatus = z.infer<typeof usageStatus>;
// 機能 1 つの使われ方。uses は判定に使う日の合計。days は使われた日だけを新しい順に持つ。使った人は数だけで、誰かは返さない
const featureUsage = z.strictObject({
  kind: z.enum(["operation", "flag"]),
  name: z.string().min(1).max(100),
  status: usageStatus,
  uses: z.int().min(0),
  days: z.array(z.strictObject({ day: z.iso.date(), uses: z.int().min(1), people: z.int().min(1) })),
});
// 機能の使われ方を読む操作（利用者の saas_feature_usage.get とマシンの machine.feature_usage.get）が返す中身。
// counted_days は数え終えた日（UTC。新しい順）。ここに無い日は 0 回でなく、数えていない日
export const featureUsageReport = z.strictObject({ counted_days: z.array(z.iso.date()), judged_days: z.int().min(1), low_below: z.int().min(1), features: z.array(featureUsage) });
export type FeatureUsageReport = z.infer<typeof featureUsageReport>;
