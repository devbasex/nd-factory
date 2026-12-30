import type { ReasonDef } from "@nd-factory/contracts/reasons";
import type { refusal } from "@nd-factory/contracts/refusal";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { z } from "zod";
import { supportsFeature } from "./features.ts";

// nd ランタイムの要求を断った・待たせた・減らした結果の返し方（docs/nd-factory/refusal-rules.md の「理由を出す相手」）。
// 見る権限をほかの理由より先に確かめる順と、新しい形を読めない版への返し方を、この 1 か所で決める。
// 操作をつなぐのは #3542 の直す順の 4 からで、まだどの操作も呼ばない

type Refusal = z.infer<typeof refusal>;
type Closed = { readonly result: "closed" };

/** 通さない理由。理由は契約の表の行で渡す */
export type RefusalCause = Omit<Refusal, "reason"> & { readonly reason: ReasonDef };

const CLOSED: Closed = { result: "closed" };
const NOT_FOUND: Refusal = { result: "refused", reason: "not_found", next: "none" };

export type RequestCheck<Found> = {
  /** 頼まれた対象を読む。無ければ null */
  readonly read: () => Promise<Found | null>;
  /** 出した側が、対象を見てよいか */
  readonly canSee: (found: Found) => boolean;
  /** 見てよい相手の要求を、通す（null）か、もう終わっている（closed）か、通さない理由を決める */
  readonly judge: (found: Found) => Promise<RefusalCause | "closed" | null>;
};

/** 要求を確かめた結果。answer が null なら通す。found は、見てよい対象があるときだけ持つ */
export type CheckedRequest<Found> = { readonly found: Found; readonly answer: Refusal | Closed | null } | { readonly found: null; readonly answer: Refusal };

/** 見る権限を確かめてから、ほかの理由を調べる。見る権限の無い相手には、対象が無いときと同じ結果を返し、judge を呼ばない */
export async function checkRequest<Found>({ read, canSee, judge }: RequestCheck<Found>): Promise<CheckedRequest<Found>> {
  const found = await read();
  if (found === null || !canSee(found)) return { found: null, answer: NOT_FOUND };
  const cause = await judge(found);
  if (cause === null) return { found, answer: null };
  if (cause === "closed") return { found, answer: CLOSED };
  // 見せてはいけない相手だと後から分かった理由も、外には「無い」としてだけ出す
  if (cause.reason.ground === "visibility") return { found: null, answer: NOT_FOUND };
  return { found, answer: { ...cause, reason: cause.reason.code } };
}

/** nd ランタイムへ返す形。新しい形を読めない版には、その操作で今読める形（`legacyOf`）で返す */
export function refusalReply<Legacy>(runtime: Pick<MachineRow, "runtime_version" | "runtime_features">, answer: Refusal | Closed, legacyOf: (refusal: Refusal) => Legacy): Refusal | Closed | Legacy {
  return answer.result === "closed" || supportsFeature(runtime, "refusal_result") ? answer : legacyOf(answer);
}
