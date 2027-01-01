import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createClock } from "@nd-factory/core/clock";
import { createDb, dynamoDocumentClient } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import { createConnectionApi } from "../modules/local/wake.ts";
import { buildRetire, noticeSilentFronts, noticeSilentMachines } from "../modules/machines/index.ts";
import { closeMachineApprovals } from "../modules/decisions/index.ts";
import { settleTransfers } from "../modules/projects/index.ts";
import { featureFlagsOf } from "../modules/saas/flags.ts";
import { purgeMovedProjectSecrets } from "../modules/secrets/purge.ts";
import type { APIGatewayProxyEventV2, Context } from "aws-lambda";
import { createScheduledHandler, type ScheduledDeps } from "./scheduled-fn.ts";
import { carryAccessOf, editorAccessOf, tableNamesOf } from "./api-fn.ts";
import { closeMachineLinks } from "../modules/local/relay-links.ts";
import { purgeLeftConsultations } from "../modules/local/consultations.ts";
import { purgeExpiredCarries, removeMachineCarries } from "../modules/local/session-carries.ts";

// 定期ジョブの Lambda の起点（EventBridge Scheduler が 10 分ごとに呼ぶ）。仕事の中身は scheduled-fn.ts にあり、ここは実際の依存（表・時計・ログ・
// WebSocket の接続を切る管理 API）を環境変数から組んで渡すだけである。管理 API の端点の環境変数が無ければ、接続を切らない

// 関数の名前（ログの文脈の fn）
const FN = "scheduled-fn";

// 起点が渡す依存。表の名前が足りなければ投げる（Lambda の失敗として残り、次の回が続ける）
export function defaultScheduledDeps(env: Readonly<Record<string, string | undefined>>, client?: DynamoDBDocumentClient): Omit<ScheduledDeps, "remainingMs"> {
  const names = tableNamesOf(env);
  if (names === null) throw Object.assign(new Error("表の名前の環境変数が足りない"), { name: "TableNamesMissing" });
  const endpoint = env["MACHINE_SOCKET_ENDPOINT"];
  const connections = endpoint === undefined || endpoint.length === 0 ? undefined : createConnectionApi(endpoint);
  const db = createDb(client ?? dynamoDocumentClient(), names);
  const clock = createClock();
  const log = createLogger({ request_id: "scheduled", fn: FN, endpoint: "scheduled" });
  const { carries } = carryAccessOf(env, log);
  const flags = featureFlagsOf(db, clock, log);
  return {
    db,
    clock,
    log,
    buildRetire,
    closeApprovals: (machineId) => closeMachineApprovals(db, machineId, clock.epochMs(), log),
    closeEditors: async (machineId) => {
      await closeMachineLinks({ access: editorAccessOf(env, client).editors, db, nowMs: clock.epochMs(), log }, machineId);
    },
    noticeSilentMachines: (watched, outOfTime) => noticeSilentMachines({ db, clock, log }, watched, outOfTime),
    noticeSilentFronts: (watched, outOfTime) => noticeSilentFronts({ db, clock, log, flags }, watched, outOfTime),
    removeCarries: async (machineId) => {
      if (carries !== undefined) await removeMachineCarries(carries.store, db, machineId);
    },
    purgeLeftConsultations: (machineId) => purgeLeftConsultations(db, machineId),
    purgeExpiredCarries: async (pending, outOfTime) => {
      if (carries !== undefined) await purgeExpiredCarries(carries, db, pending, clock.epochMs(), outOfTime);
    },
    settleTransfers: (outOfTime) => settleTransfers({ db, clock, log }, outOfTime),
    purgeMovedSecrets: (outOfTime) => purgeMovedProjectSecrets({ db, log }, outOfTime),
    closeConnection: async (connectionId) => {
      await connections?.delete(connectionId);
    },
  };
}

// 呼ばれるたびに依存を組む（10 分に 1 回で、組む費用は小さい）。実行環境の起動で表の名前が足りなくても読み込みは失敗しない
export async function handler(event: APIGatewayProxyEventV2 | unknown, context: Context): Promise<void> {
  await createScheduledHandler(defaultScheduledDeps(process.env))(event, context);
}
