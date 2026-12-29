import { projectPurgeMarkCodec, PURGE_PENDING } from "@nd-factory/contracts/rows/local";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";

/** 永久にアーカイブしたプロジェクトの削除待ちの行を足す書き込み。定期ジョブが、アーカイブの時刻から 1 年の後に承認とプロジェクトの行を消す */
export const projectPurgeMark = (projectId: string, archivedAt: string, onConflict: TransactItem["onConflict"]): TransactItem =>
  putIfAbsent({ table: "local", item: rowToCreate(projectPurgeMarkCodec, { project_id: projectId, archived_at: archivedAt, purge_pending: PURGE_PENDING }), onConflict });
