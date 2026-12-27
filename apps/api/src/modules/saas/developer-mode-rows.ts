import type { AuditSaasChange } from "@nd-factory/contracts/rows/audit";
import { DEVELOPER_MODE_SK_PREFIX, developerModeCodec, developerModeKey, developerModePk, type DeveloperModeRow } from "@nd-factory/contracts/rows/saas";
import { deleteIfVersion, type ConflictRule, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { loadAll, type Loaded } from "../projects/rows.ts";

// 開発者モードの行（docs/nd-factory/detail/saas-admin.md の「開発者モード」）の読みと消す件

export const developerModesOf = (db: Db, userId: string): Promise<Loaded<DeveloperModeRow>[]> => loadAll(db, developerModeCodec, developerModePk(userId), DEVELOPER_MODE_SK_PREFIX, "saas");

/** その利用者が、どれかのプロジェクトに開発者モードを入れているか */
export const hasDeveloperMode = async (db: Db, userId: string): Promise<boolean> => (await developerModesOf(db, userId)).length > 0;

export const deleteDeveloperMode = ({ row, stored }: Loaded<DeveloperModeRow>, onConflict: ConflictRule): TransactItem =>
  deleteIfVersion({ table: "saas", key: developerModeKey(row), expect: { version: stored.version, incarnation: stored.incarnation }, onConflict });

// その利用者の開発者モードをすべて切る件と、記録に残す変更。SaaS オーナーを外れるときと退会するときに使う
export async function releaseDeveloperModesOf(db: Db, userId: string, onConflict: ConflictRule): Promise<{ readonly writes: readonly TransactItem[]; readonly changes: readonly AuditSaasChange[] }> {
  const modes = await developerModesOf(db, userId);
  return {
    writes: modes.map((mode) => deleteDeveloperMode(mode, onConflict)),
    changes: modes.map(({ row }) => ({ kind: "developer_mode", user_id: row.user_id, project_id: row.project_id, before: true, after: false })),
  };
}
