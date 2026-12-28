import { newMigrateId } from "@nd-factory/core/ids";
import type { Context } from "aws-lambda";
import { createMigrateHandler, startEventOf, type MigrateEvent, type ScheduledMigrateEvent } from "./migrate.ts";
import { rowVersionDeps } from "./row-version-deps.ts";

// 表の移しの Lambda の起点。運用者が表の用途と新しい migrate_id で起こすか、スケジュールが導入の時の移行のために起こす。
// 仕事の中身は migrate.ts にあり、ここは実際の依存を環境変数から組んで渡すだけである

export async function handler(event: MigrateEvent | ScheduledMigrateEvent, context: Context): Promise<void> {
  await createMigrateHandler(rowVersionDeps(process.env, "migrate"))(startEventOf(event, newMigrateId), context);
}
