import { newMigrateId } from "@nd-factory/core/ids";
import { stableReadsTo } from "@nd-factory/core/stable-reads";
import type { Context } from "aws-lambda";
import { createExpiryHandler, type ExpiryEvent, isExpiryEvent } from "./expiry.ts";
import { createMigrateHandler, startEventOf, type MigrateEvent, type ScheduledMigrateEvent } from "./migrate.ts";
import { rowVersionDeps } from "./row-version-deps.ts";

// 表の移しの Lambda の起点。運用者が表の用途と新しい migrate_id で起こすか、スケジュールが導入の時の移行のために起こす。
// 期限を足す移しは、運用者が新しい expiry_id で起こしたときだけ動く。
// 仕事の中身は migrate.ts と expiry.ts にあり、ここは実際の依存を環境変数から組んで渡すだけである

export async function handler(event: MigrateEvent | ScheduledMigrateEvent | ExpiryEvent, context: Context): Promise<void> {
  const deps = { ...rowVersionDeps(process.env, "migrate"), stableReads: stableReadsTo(process.env) };
  if (isExpiryEvent(event)) return createExpiryHandler(deps)(event, context);
  await createMigrateHandler(deps)(startEventOf(event, newMigrateId), context);
}
