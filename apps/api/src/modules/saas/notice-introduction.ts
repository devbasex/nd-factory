import type { FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { AuditSaasChange } from "@nd-factory/contracts/rows/audit";
import { globalFlagCodec, globalFlagKey, noticeFlagMarkCodec, noticeFlagMarkKey, userFlagCodec, userFlagKey, type GlobalFlagRow, type UserFlagRow } from "@nd-factory/contracts/rows/saas";
import { auditItem } from "@nd-factory/core/audit";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { newId, type Id } from "@nd-factory/core/ids";
import { load } from "../projects/rows.ts";

// 通知のトグルの導入（docs/nd-factory/detail/saas-admin.md の「通知のトグルの導入」）。導入の前から通知を受けていた利用者に、利用者の段の On を付ける。
// 表の移しの関数は db-saas の Query を持たないので、行は鍵で 1 つずつ読む

const GRANT_ATTEMPTS = 3;

export const noticeFlagsIntroduced = async (db: Db): Promise<boolean> => (await load(db, noticeFlagMarkCodec, noticeFlagMarkKey(), "saas")) !== null;

// 導入を終えた印を、まだ無ければ作る件
export async function noticeFlagMarkWrites(db: Db, nowIso: string): Promise<readonly TransactItem[]> {
  if (await noticeFlagsIntroduced(db)) return [];
  return [putIfAbsent({ table: "saas", item: rowToCreate(noticeFlagMarkCodec, { introduced_at: nowIso }), onConflict: "rebuild" })];
}

// 導入の時の移行が変えたことの、主体「移行」の操作の記録
export const migrationAudit = (clock: Clock, migrateId: string, changes: readonly AuditSaasChange[]): TransactItem =>
  auditItem(
    {
      auditId: newId("aud", clock),
      requestId: migrateId,
      at: clock.iso(),
      actor: { principal: { kind: "migration" }, mcpClientName: null },
      channel: "migration",
      operation: null,
      targetIds: {},
      projectId: null,
      result: { outcome: "ok", status: 200, reasons: [] },
      itemIndex: null,
      saas: changes,
    },
    null,
    clock,
  );

// 利用者 1 人に、names のうちまだ値の無いフラグの利用者の段の On を付け、付けた数を返す。SaaS オーナーがすでに決めた値（その人の値と、全体の Off）は変えない。
// 並んだ変更に外れ続けたら投げる（印を書かずに終わり、流し直せる）
export async function grantFlagsByMigration(db: Db, clock: Clock, userId: Id<"usr">, names: readonly FeatureFlagName[], migrateId: string): Promise<number> {
  for (let attempt = 0; attempt < GRANT_ATTEMPTS; attempt += 1) {
    // 退会して、通知先の行だけが消えるのを待つ人には付けない
    if ((await db.get("users", { pk: `USER#${userId}`, sk: "USER" }, true)) === null) return 0;
    const missing: FeatureFlagName[] = [];
    for (const name of names) {
      const [own, global] = await Promise.all([load(db, userFlagCodec, userFlagKey({ name, user_id: userId } as UserFlagRow), "saas"), load(db, globalFlagCodec, globalFlagKey({ name } as GlobalFlagRow), "saas")]);
      if (own === null && global?.row.on !== false) missing.push(name);
    }
    if (missing.length === 0) return 0;
    const updated_at = clock.iso();
    const outcome = await writeAtomically(db, [
      ...missing.map((name) => putIfAbsent({ table: "saas", item: rowToCreate(userFlagCodec, { name, user_id: userId, on: true, updated_at, version: 1 }), onConflict: "rebuild" })),
      migrationAudit(clock, migrateId, missing.map((name) => ({ kind: "flag", name, level: "user", user_id: userId, before: null, after: true }))),
    ]);
    if (outcome.ok) return missing.length;
  }
  throw new Error("通知のトグルの導入で、利用者の値を書けない");
}
