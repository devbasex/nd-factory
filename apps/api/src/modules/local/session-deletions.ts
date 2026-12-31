import { ndfValuesKey, ownIssuesKey, sessionBranchesKey, sessionContainerKey, type SessionContainerRow, sessionHandoffPrefix, sessionQueueKey } from "@nd-factory/contracts/rows/local";
import { acceptanceTestPrefix, acceptanceTestsPrefix } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { diffDelete } from "./consultation-diffs.ts";
import { purgeConsultation } from "./consultations.ts";
import { ANY, purgePrefix } from "./rows.ts";
import { purgeTalks } from "./run-talks.ts";

// 削除したセッションの、行と別に消すもの。相談は会話も、実行の会話の会話ログ（#1458）と受け入れテストの見出しと行（#2520）と引継ぎ文書の写しはどのセッションでも消す。
// 写しは、一覧が全部でない間は消さずに残すので数が決まらず、行と同じトランザクションに入れない
export async function purgeSession(db: Db, row: SessionContainerRow, userId: string | undefined): Promise<void> {
  if (row.consultation !== undefined) await purgeConsultation(db, userId, row);
  await purgeTalks(db, row.machine_id, row.session_id);
  for (const prefix of [acceptanceTestsPrefix(row.session_id), acceptanceTestPrefix(row.session_id), sessionHandoffPrefix(row.session_id)]) await purgePrefix(db, row.machine_id, prefix);
}

// 削除したセッションのキューと分けたブランチの一覧と ndf設定の値は、行と一緒に消す
export function deletedWrites(row: SessionContainerRow): TransactItem[] {
  const keys = [sessionQueueKey(row), sessionBranchesKey(row), ownIssuesKey(row), ownIssuesKey({ ...row, authored: true }), ndfValuesKey({ machine_id: row.machine_id, place: row.session_id })];
  return [
    { table: "local", op: "delete", key: sessionContainerKey(row), condition: cond.eq("version", row.version), onConflict: "fail" },
    ...keys.map((key): TransactItem => ({ table: "local", op: "delete", key, condition: ANY, onConflict: "fail" })),
    ...(row.consultation === undefined ? [] : [diffDelete(row.machine_id, row.session_id)]),
  ];
}
