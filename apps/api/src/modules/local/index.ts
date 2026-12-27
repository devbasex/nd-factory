import type { OperationDef } from "@nd-factory/contracts/operation";
import type { Target } from "@nd-factory/core/authorize";
import { handlers, machineRoutes, TARGETLESS_OPERATIONS } from "./parts.generated.ts";

export type { LocalDeps } from "./deps.ts";

// 手元の会話のモジュール（#399・#400・#402・#617・#625・#626）の入口。領域は parts/<領域>.ts に 1 つずつ置き、npm run generate が parts.generated.ts に集める（#2852）。
// 領域のファイルが書き出すもの:
// - handlers: 会話の読み出しと、手元の入力とセッションのコンテナの操作のハンドラー
// - machineRoutes: エンドポイント machine が照合の後に呼ぶ部品（チャンクの受け取り・ハートビートの行の書き込み・手元の入力の受け渡しなど）。書き込みを返すだけか、自分で書くかは、部品ごとに書く
// - TARGETLESS_OPERATIONS: 対象を「none」とする操作の名前。書かない操作の対象は、api-fn.ts の targetOf が要素の中身から決める

export const createLocalMachineRoutes = machineRoutes;
export type LocalMachineRoutes = Readonly<ReturnType<typeof machineRoutes>>;

export const createLocalHandlers = handlers;

const TARGETLESS: ReadonlySet<string> = new Set(TARGETLESS_OPERATIONS);

// どの操作の対象も、今ある対象を指さない（none）。持ち主の照合は、チームの席でなく、ハンドラーが持ち主のパーティションを読んで行う。
// TARGETLESS_OPERATIONS に無い操作は null
export function localTargetOf(op: OperationDef): Target | null {
  return TARGETLESS.has(op.name) ? { kind: "none" } : null;
}
