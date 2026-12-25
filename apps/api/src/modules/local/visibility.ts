import type { Principal } from "@nd-factory/core/auth";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";

// 手元の会話とマシンを読める主体の判定（machines.md の I30）。手元のマシンと手元の会話のどの読み出しも、この 1 か所を通す。
// オーガナイザー専用の委任の印は Principal の型にまだ無い（#10 が足す）。足すまでの間、判定はこの印を読む分岐を持ち、テストが印を立てた主体を作る
type OrganizerOnlyMark = { readonly organizerOnly?: boolean };

/** 本人として動く主体。本人のログインと、本人と同じ範囲で動くミッションの証明（docs/nd-factory/mission-freedom.md の「ミッションの証明」） */
export type SelfPrincipal = Extract<Principal, { kind: "human" } | { kind: "mission" }>;
export const isSelf = (principal: Principal): principal is SelfPrincipal => principal.kind === "human" || principal.kind === "mission";

// 主体が、持ち主のマシンとその会話を読めるか。読めるのは持ち主本人のログインとミッションの証明と、持ち主が範囲に「自分の手元のマシン」を選んだふつうの委任だけ。
// 同じチームの人・ほかの人の委任・オーガナイザー専用の委任・ランナー・マシン・ほかの主体は読めない
export function localReadAllowed(principal: Principal & OrganizerOnlyMark, ownerId: Id<"usr">): boolean {
  switch (principal.kind) {
    case "human":
    case "mission":
      return principal.userId === ownerId;
    case "delegation":
      return principal.organizerOnly !== true && principal.userId === ownerId && principal.scope.localMachines === true;
    default:
      return false;
  }
}

/** 主体が、自分のマシンとその会話を読めるか。読めるのは本人のログインとミッションの証明と、範囲に「自分の手元のマシン」を選んだふつうの委任だけ */
export function readsOwnLocal<P extends Principal & OrganizerOnlyMark>(principal: P): principal is P & (SelfPrincipal | Extract<Principal, { kind: "delegation" }>) {
  return (isSelf(principal) || principal.kind === "delegation") && localReadAllowed(principal, principal.userId);
}

/** 読めないときも、無いときと同じに返す空の一覧 */
export const EMPTY_LIST: HandlerOutput = { result: { ok: true, items: [], next_cursor: null }, writes: [] };
