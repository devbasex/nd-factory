import { isSelf, type Principal } from "@nd-factory/core/auth";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";

// 手元の会話とマシンを読める主体の判定（machines.md の I30）。手元のマシンと手元の会話のどの読み出しも、この 1 か所を通す。
// オーガナイザー専用の委任の印は Principal の型にまだ無い（#10 が足す）。足すまでの間、判定はこの印を読む分岐を持ち、テストが印を立てた主体を作る
type OrganizerOnlyMark = { readonly organizerOnly?: boolean };

// 主体が、持ち主のマシンとその会話を読めるか。読めるのは持ち主本人のログインと、持ち主が範囲に「自分の手元のマシン」を選んだふつうの委任だけ。
// 同じチームの人・ほかの人の委任・オーガナイザー専用の委任・ランナー・マシン・ほかの主体は読めない
export function localReadAllowed(principal: Principal & OrganizerOnlyMark, ownerId: Id<"usr">): boolean {
  switch (principal.kind) {
    case "human":
      return principal.userId === ownerId;
    case "delegation":
      return principal.organizerOnly !== true && principal.userId === ownerId && principal.scope.localMachines === true;
    default:
      return false;
  }
}

/** 主体が、自分のマシンとその会話を読めるか。読めるのは本人のログインと、範囲に「自分の手元のマシン」を選んだふつうの委任だけ */
export function readsOwnLocal<P extends Principal & OrganizerOnlyMark>(principal: P): principal is P & Extract<Principal, { kind: "human" | "delegation" }> {
  return (principal.kind === "human" || principal.kind === "delegation") && localReadAllowed(principal, principal.userId);
}

/** 主体が、自分のマシンそのもの（一覧と NDF の定義）を読めるか。会話を読める主体に、ミッションの証明を足したもの */
export function readsOwnMachines(principal: Principal): principal is Extract<Principal, { kind: "human" | "mission" | "delegation" }> {
  return isSelf(principal) || readsOwnLocal(principal);
}

/** 読めないときも、無いときと同じに返す空の一覧 */
export const EMPTY_LIST: HandlerOutput = { result: { ok: true, items: [], next_cursor: null }, writes: [] };
