import { isPending } from "@nd-factory/contracts/operation";
import { itemFailureOf } from "@nd-factory/contracts/reasons";
import { operationByName, type OperationName } from "@nd-factory/contracts/operations";
import { authorize, type ConfirmationStage, type ScopeReader } from "@nd-factory/core/authorize";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";

// サーバーの中から、フロントがふだん呼ぶ操作を、同じ形の検証・同じ認可・同じハンドラーで呼ぶ（docs/nd-factory/detail/setting-plans.md の「設定の案」）。
// 書き込みは返すだけで、確定するのは呼び手である

/** 操作を 1 件呼ぶ。形に合わないか、認可が断ったものは、dispatch と同じ理由で返す */
export type Operate = (ctx: HandlerContext, name: OperationName, item: Readonly<Record<string, unknown>>) => Promise<HandlerOutput>;

/** handlers は、操作の表の名前ごとのハンドラー。表を組み終える前に渡せるよう、呼ぶときに引く */
export function createOperate(deps: { readonly scope: ScopeReader; readonly stage?: ConfirmationStage; readonly handlers: () => Readonly<Record<string, Handler>> }): Operate {
  return async (ctx, name, item) => {
    const op = operationByName(name);
    const handler = deps.handlers()[name];
    if (op === undefined || isPending(op.item) || handler === undefined) throw new Error(`呼べる操作が無い: ${name}`);
    const parsed = op.item.safeParse(item);
    if (!parsed.success) return { result: itemFailureOf("item_invalid"), writes: [] };
    const decision = await authorize(ctx.principal, op, [parsed.data], deps.scope, undefined, deps.stage);
    if ("reject" in decision) return { result: itemFailureOf("human_only"), writes: [] };
    const authz = decision.items[0];
    if (authz === undefined) return { result: itemFailureOf("not_found"), writes: [] };
    if (authz.decision === "deny") return { result: { ok: false, status: authz.status, reason: authz.reason }, writes: [] };
    return handler(parsed.data, { ...ctx, authz });
  };
}

/** 本人として操作のハンドラーを呼ぶときの文脈。人の要求を持たないので、外へ働きかける直前の要求元の照合（checkRequester）は通さない */
export const humanContextOf = (db: Db, clock: Clock, userId: Id<"usr">): HandlerContext => ({
  principal: { kind: "human", userId, cognitoSub: "", sessionId: "", boundAuthTime: "", authTime: 0 },
  channel: "screen",
  authz: { decision: "allow", projectId: null, role: null },
  clock,
  db,
  sessionRevokedAt: null,
  checkRequester: (async () => false) as HandlerContext["checkRequester"],
  attemptId: newId("aud", clock),
  requestScope: new Map(),
});

const PLANNING = Symbol("operate.planning");

/** 設定の案を受けるときの文脈。確定ではないので、呼ばれた操作は、この関数で確かめられないことを確定のときに任せてよい */
export const planningContextOf = (db: Db, clock: Clock, userId: Id<"usr">): HandlerContext => ({ ...humanContextOf(db, clock, userId), requestScope: new Map([[PLANNING, true]]) });
export const isPlanning = (ctx: HandlerContext): boolean => ctx.requestScope.get(PLANNING) === true;

const REPOSITORIES_DEFERRED = Symbol("operate.repositories-deferred");

/**
 * セッションの AI が出した設定の案を、マシンの API の関数が受けるときの文脈。GitHub へは問い合わせず、リポジトリを登録できるかは確定に任せる
 * （docs/nd-factory/mission-setting-plans.md の「案を受けるときは、外へ働きかけない」）
 */
export const sessionPlanningContextOf = (db: Db, clock: Clock, userId: Id<"usr">): HandlerContext => ({
  ...humanContextOf(db, clock, userId),
  requestScope: new Map([[PLANNING, true], [REPOSITORIES_DEFERRED, true]]),
});
export const areRepositoriesDeferred = (ctx: HandlerContext): boolean => ctx.requestScope.get(REPOSITORIES_DEFERRED) === true;
