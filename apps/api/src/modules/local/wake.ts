// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- WebSocket の接続への通知は API Gateway の管理 API を直に使う（#399 の詳細設計。横断の部品に管理 API の呼び出しは無い）
import { ApiGatewayManagementApiClient, DeleteConnectionCommand, PostToConnectionCommand } from "@aws-sdk/client-apigatewaymanagementapi";
import type { SocketMessage } from "@nd-factory/contracts/machine-endpoint";
import { readRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec } from "@nd-factory/contracts/rows/local";
import { cond, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { LocalDeps } from "./index.ts";

// WebSocket の接続への通知（wake・input）と、接続を切る要求。接続の行は持ち主のパーティションの CONNECTION#<マシン>。
// 送れなかったときは投げずにログへ残す（読み出しの応答と登録解除の確定を変えない）

// API Gateway の管理 API の薄い包み。テストは偽を渡す。post の "gone" は接続がもう無い（410）
export type ConnectionApi = {
  post(connectionId: string, data: string): Promise<"sent" | "gone">;
  delete(connectionId: string): Promise<void>;
};

// 管理 API の端点（https://<API の ID>.execute-api.<リージョン>.amazonaws.com/<ステージ>）から、本物の包みを作る
export function createConnectionApi(endpoint: string, client?: ApiGatewayManagementApiClient): ConnectionApi {
  const api = client ?? new ApiGatewayManagementApiClient({ endpoint });
  return {
    async post(connectionId, data) {
      try {
        await api.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: new TextEncoder().encode(data) }));
        return "sent";
      } catch (error) {
        if (error instanceof Error && (error.name === "GoneException" || (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 410)) return "gone";
        throw error;
      }
    },
    async delete(connectionId) {
      try {
        await api.send(new DeleteConnectionCommand({ ConnectionId: connectionId }));
      } catch (error) {
        // 接続がもう無い
        if (error instanceof Error && error.name === "GoneException") return;
        throw error;
      }
    },
  };
}

// 持ち主のすべてのマシン（machineId があればその 1 台）の接続へ、知らせを 1 回ずつ送る。410 の接続の行は、その接続 ID を条件に消す。送った数を返し、障害は投げない
export async function wakeMachines(deps: LocalDeps, db: Db, ownerId: Id<"usr">, message: { readonly type: SocketMessage["type"]; readonly machineId?: string } = { type: "wake" }): Promise<number> {
  const api = deps.connections;
  if (api === undefined) return 0;
  let sent = 0;
  try {
    const rows: StoredRow[] = [];
    let startKey: StoredRow | null = null;
    do {
      const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: `USER#${ownerId}` }, sort: { column: "sk", op: "begins_with", value: `CONNECTION#${message.machineId ?? ""}` } }, { consistent: true, startKey });
      rows.push(...page.items);
      startKey = page.lastKey;
    } while (startKey !== null);
    for (const raw of rows) {
      const read = readRow(connectionCodec, raw);
      if (!read.ok) continue;
      const row = read.row;
      try {
        const result = await api.post(row.connection_id, JSON.stringify({ type: message.type } satisfies SocketMessage));
        if (result === "sent") {
          sent += 1;
          continue;
        }
        // 接続がもう無い。同じ接続 ID のままのときだけ行を消す（新しい接続の行を消さない）
        await writeAtomically(db, [{ table: "local", op: "delete", key: { pk: `USER#${row.user_id}`, sk: `CONNECTION#${row.machine_id}` }, condition: cond.eq("connection_id", row.connection_id), onConflict: "fail" }]);
      } catch (error) {
        deps.log?.warn("wake を送れない", { error: error instanceof Error ? error.name : "unknown" });
      }
    }
  } catch (error) {
    deps.log?.warn("接続の行を読めない", { error: error instanceof Error ? error.name : "unknown" });
  }
  return sent;
}
