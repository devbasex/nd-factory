import { ndfValuesKey, ownIssuesKey, sessionBranchesKey, sessionContainerKey, type SessionContainerRow, sessionQueueKey } from "@nd-factory/contracts/rows/local";
import { acceptanceTestPrefix, acceptanceTestsPrefix } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { diffDelete } from "./consultation-diffs.ts";
import { purgeConsultation } from "./consultations.ts";
import { ANY, purgePrefix } from "./rows.ts";
import { purgeTalks } from "./run-talks.ts";
import { handoffDeletes } from "./session-handoffs.ts";

// 削除したセッションの、行と別に消すもの。相談は会話も、実行の会話の会話ログ（#1458）と受け入れテストの見出しと行（#2520）はどのセッションでも消す
export async function purgeSession(db: Db, row: SessionContainerRow, userId: string | undefined): Promise<void> {
  if (row.consultation !== undefined) await purgeConsultation(db, userId, row);
  await purgeTalks(db, row.machine_id, row.session_id);
  for (const prefix of [acceptanceTestsPrefix(row.session_id), acceptanceTestPrefix(row.session_id)]) await purgePrefix(db, row.machine_id, prefix);
}

// 削除したセッションのキューと分けたブランチの一覧と ndf設定の値と引継ぎ文書の写しは、行と一緒に消す
export async function deletedWrites(db: Db, row: SessionContainerRow): Promise<TransactItem[]> {
  const keys = [sessionQueueKey(row), sessionBranchesKey(row), ownIssuesKey(row), ownIssuesKey({ ...row, authored: true }), ndfValuesKey({ machine_id: row.machine_id, place: row.session_id })];
  return [
    { table: "local", op: "delete", key: sessionContainerKey(row), condition: cond.eq("version", row.version), onConflict: "fail" },
    ...keys.map((key): TransactItem => ({ table: "local", op: "delete", key, condition: ANY, onConflict: "fail" })),
    ...(await handoffDeletes(db, row.machine_id, row.session_id)),
    ...(row.consultation === undefined ? [] : [diffDelete(row.machine_id, row.session_id)]),
  ];
}
