import type { OperationDef } from "@nd-factory/contracts/operation";
import type { Target } from "@nd-factory/core/authorize";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import { localMessagesListHandler, localSessionsListHandler } from "./reads.ts";

// 手元の会話のモジュール（#399）。この入口は、会話の読み出し 2 つの操作のハンドラーの表を組む。
// チャンクの受け取り（エンドポイント machine）と、読み出しの後に持ち主のマシンを起こす通知は、後の単位が足す

export type LocalDeps = {
  // 読み出しのログ（件数と大きさだけを出す。本文は出さない）。無ければ出さない
  readonly log?: Logger;
};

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
