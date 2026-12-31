import { z } from "zod";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import { expireAfterDays, expireAt, type RowKey, sha256Hex, versionlessRow } from "../rows/common.ts";
import { githubRepositoryId, githubVisibility } from "../rows/local/github-requests.ts";
import { commitSha, githubRepo, repoPath, utcDateTime } from "../values.ts";

// 渡してよい印（issues/3476/design.md の「渡してよい印」）の行の形と、本人に見せる確認のカードの形。
// サーバーが持つのは要約値と ID だけで、文書の中身も、リポジトリやプロジェクトの名前も持たない

/** 印を残す日数。過ぎたら、もう一度確認する */
export const DEVELOPMENT_CONFIRMATION_KEEP_DAYS = 30;

/** 印を付けたときの渡す先。どれかが変われば、印は使えない */
export const confirmedDestination = z.strictObject({
  // GitHub の数の ID。名前を変えても同じものを指せる
  repository_id: githubRepositoryId,
  visibility: githubVisibility,
  project_id: idOf("prj"),
  team_id: idOf("team"),
});
export type ConfirmedDestination = z.infer<typeof confirmedDestination>;

export const developmentConfirmationRow = versionlessRow(1, {
  user_id: idOf("usr"),
  confirmation_id: idOf("dcf"),
  // 渡す中身の要約値（packages/core/src/development/content-digest.ts）
  digest: sha256Hex,
  // null は、渡す先が決まる前に付けた印（オンボーディングの「あとで作る」）
  destination: confirmedDestination.nullable(),
  created_at: utcDateTime,
  expire_at: expireAt,
});
export type DevelopmentConfirmationRow = z.infer<typeof developmentConfirmationRow>;

export const developmentConfirmationExpireAt = (createdAt: string): number => expireAfterDays(createdAt, DEVELOPMENT_CONFIRMATION_KEEP_DAYS);
/** 要約値ごとに頭をそろえ、1 つの要約値の印だけを引けるようにする */
export const developmentConfirmationPrefix = (digest: string): string => `DEVELOPMENT_CONFIRMATION#${digest}#`;
export const developmentConfirmationKey = (row: Pick<DevelopmentConfirmationRow, "user_id" | "digest" | "confirmation_id">): RowKey => ({
  pk: `USER#${row.user_id}`,
  sk: `${developmentConfirmationPrefix(row.digest)}${row.confirmation_id}`,
});
export const developmentConfirmationCodec = rowCodec({ latest: { version: 1, schema: developmentConfirmationRow }, writeVersion: 1, keyOf: developmentConfirmationKey });

/**
 * 確認のカード。コマンドが結果の最後の 1 行に出し、フロントが会話の中に描く。文書の中身は入れず、フロントが commit の版を読む。
 * folder は ndf-home の中の移行の記録のフォルダで、files/ に渡す文書、issues/ に Issue の文、message.md に始めの依頼に足す文、withheld.md に渡さないものの一覧がある
 */
export const developmentConfirmationCard = z.strictObject({
  card: z.literal("development_confirmation"),
  source: z.strictObject({ project_id: idOf("prj"), repository: githubRepo, commit: commitSha, folder: repoPath }),
  destination: z.strictObject({
    repository: z.strictObject({ id: githubRepositoryId, name: githubRepo }),
    visibility: githubVisibility,
    project: z.strictObject({ project_id: idOf("prj"), name: z.string().min(1) }),
    team: z.strictObject({ team_id: idOf("team"), name: z.string().min(1) }),
  }),
  // folder の中のパス。渡すものの全部で、要約値はこの並びから取る
  files: z.array(repoPath.regex(/^(files\/.+|issues\/[^/]+\.md|message\.md)$/)).min(1),
  // 検査で見つけた、本人が決める所。line が null なら、ファイルの名前にある。結果は会話の記録に残るので、見つけた文字は入れず、フロントが読んだ文書の行から出す
  findings: z.array(z.strictObject({ path: repoPath, line: z.int().min(1).nullable() })),
});
export type DevelopmentConfirmationCard = z.infer<typeof developmentConfirmationCard>;
