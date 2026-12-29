import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { type RowKey, versionlessRow } from "../common.ts";

// 削除待ちの行

// 削除待ちのフラグの値（スパースインデックス purge-pending のパーティションキー。フラグを消すとインデックスから外れる）
export const PURGE_PENDING = "1";

// マシンの削除待ち（MACHINE#<マシン> / PURGE）。作ると消すだけ
export const purgeMarkRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  user_id: idOf("usr"),
  deleted_at: utcDateTime,
  purge_pending: z.literal(PURGE_PENDING),
});
export type PurgeMarkRow = z.infer<typeof purgeMarkRow>;
export const purgeMarkKey = (row: PurgeMarkRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "PURGE" });

// 利用者の削除待ち（USER#<利用者> / PURGE_USER）。利用者を消すトランザクション（users.delete）が作り、定期ジョブが消し終えたら消す
export const userPurgeMarkRow = versionlessRow(1, {
  user_id: idOf("usr"),
  requested_at: utcDateTime,
  purge_pending: z.literal(PURGE_PENDING),
});
export type UserPurgeMarkRow = z.infer<typeof userPurgeMarkRow>;
export const userPurgeMarkKey = (row: UserPurgeMarkRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: "PURGE_USER" });

// チームの削除待ち（TEAM#<チーム> / PURGE_TEAM）。チームを消すトランザクション（teams.delete）が作り、定期ジョブが表 teams の
// チームの区切りの残りの行（招待・月の使った量・GitHub の導入など）を消し終えたら消す（#131）。索引には鍵の列で載り、チームの ID は区切りの鍵から読む
export const teamPurgeMarkRow = versionlessRow(1, {
  team_id: idOf("team"),
  requested_at: utcDateTime,
  purge_pending: z.literal(PURGE_PENDING),
});
export type TeamPurgeMarkRow = z.infer<typeof teamPurgeMarkRow>;
export const teamPurgeMarkKey = (row: TeamPurgeMarkRow): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: "PURGE_TEAM" });

// 永久にアーカイブしたプロジェクトの削除待ち（PROJECT#<プロジェクト> / PURGE_PROJECT）。アーカイブの確定のトランザクション（projects.archive）が作り、
// 定期ジョブが PROJECT_RETENTION_DAYS の後に承認とプロジェクトの区切りを消し終えたら消す（docs/nd-factory/detail/database.md の
// 「永久にアーカイブしたプロジェクトの片付け」）。プロジェクトの ID は、索引に載る区切りの鍵から読む
export const PROJECT_RETENTION_DAYS = 365;
export const projectPurgeMarkRow = versionlessRow(1, {
  project_id: idOf("prj"),
  archived_at: utcDateTime,
  purge_pending: z.literal(PURGE_PENDING),
});
export type ProjectPurgeMarkRow = z.infer<typeof projectPurgeMarkRow>;
export const projectPurgeMarkKey = (row: Pick<ProjectPurgeMarkRow, "project_id">): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: "PURGE_PROJECT" });

export const purgeMarkCodec = rowCodec({ latest: { version: 1, schema: purgeMarkRow }, writeVersion: 1, keyOf: purgeMarkKey });
export const userPurgeMarkCodec = rowCodec({ latest: { version: 1, schema: userPurgeMarkRow }, writeVersion: 1, keyOf: userPurgeMarkKey });
export const teamPurgeMarkCodec = rowCodec({ latest: { version: 1, schema: teamPurgeMarkRow }, writeVersion: 1, keyOf: teamPurgeMarkKey });
export const projectPurgeMarkCodec = rowCodec({ latest: { version: 1, schema: projectPurgeMarkRow }, writeVersion: 1, keyOf: projectPurgeMarkKey });
