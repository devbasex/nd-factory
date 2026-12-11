import type { OperationDef } from "@nd-factory/contracts/operation";
import type { Target } from "@nd-factory/core/authorize";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { localMessagesListHandler, localSessionsListHandler } from "./reads.ts";
import { buildSessionWrites, buildStatusWrites, requestIntervalOf } from "./rows.ts";
import type { ConnectionApi } from "./wake.ts";

// 手元の会話のモジュール（#399）。この入口は、会話の読み出し 2 つの操作のハンドラーの表を組む。
// チャンクの受け取り（エンドポイント machine の local_messages）は、後の単位が足す

export type LocalDeps = {
  // 読み出しのログ（件数と大きさだけを出す。本文は出さない）。無ければ出さない
  readonly log?: Logger;
  // WebSocket の接続への通知（wake）の送り手。無ければ起こさない
  readonly connections?: ConnectionApi;
};

// 手元のマシンのモジュール（エンドポイント machine）が、照合の後に呼ぶ手元の会話の部品。書き込みは返すだけで、自分では書かない
export type LocalMachineRoutes = {
  readonly buildSessionWrites: typeof buildSessionWrites;
  readonly buildStatusWrites: typeof buildStatusWrites;
  // 応答の request_interval_seconds。画面を見ている間は 2、そうでなければ 60
  readonly intervalFor: (db: Db, ownerId: Id<"usr">, nowMs: number) => Promise<2 | 60>;
};

export function createLocalMachineRoutes(_deps: LocalDeps): LocalMachineRoutes {
  return { buildSessionWrites, buildStatusWrites, intervalFor: requestIntervalOf };
}

export function createLocalHandlers(deps: LocalDeps): Readonly<Record<string, Handler>> {
  return {
    "local_sessions.list": localSessionsListHandler(deps),
    "local_messages.list": localMessagesListHandler(deps),
  };
}

const LOCAL_OPERATIONS: ReadonlySet<string> = new Set(["local_sessions.list", "local_messages.list"]);

// 2 つの操作の対象は、今ある対象を指さない（none）。持ち主の照合は、チームの席でなく、ハンドラーが持ち主のパーティションを読んで行う。
// 手元の会話の読み出しでなければ null（認可の読み手が、対象の無い操作として断つ）
export function localTargetOf(op: OperationDef): Target | null {
  return LOCAL_OPERATIONS.has(op.name) ? { kind: "none" } : null;
}
