import { STEP_UP_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import type { HumanPrincipal, Principal } from "./auth/authenticate.ts";
import type { Clock } from "./clock.ts";
import type { Id } from "./ids.ts";

// 追加認証の判定（docs/nd-factory/mfa.md の「API」）。印 stepUp の付いた操作でだけ、主体を通した後・要素を見る前に呼ぶ。
// 要素を見ないので、断りの答えは、見えない対象の有無を明かさない

// 今のサインインの確認済み。extend は 2 時間を今から数え直す。行が消えていれば（サインアウト・手段の削除など）作り直さず、偽を返す
export type StepUpConfirmation = { readonly lastCriticalAtMs: number; readonly extend: () => Promise<boolean> };

// 読み手（ポート）。中身は apps/api/src/modules/mfa/ に書く。読めないときは投げ、呼び手が 503 で断る
export type StepUpPorts = {
  readonly clock: Pick<Clock, "epochMs">;
  // フィーチャートグル mfa が、その利用者に効いているか
  isOn(userId: Id<"usr">): Promise<boolean>;
  // 同じサインインからつないだ手元の Chrome を、AI が今使っているか
  isBrowserConnected(principal: HumanPrincipal): Promise<boolean>;
  // 今のサインインの確認済み。無いか、確かめに使った手段がもう無ければ null
  confirmationOf(principal: HumanPrincipal): Promise<StepUpConfirmation | null>;
  // 手段を 1 つ以上登録しているか。前の URL で登録したパスキーも数える
  hasMethod(userId: Id<"usr">): Promise<boolean>;
};

export type StepUpReject = "human_only" | "browser_connected" | "step_up_required" | "mfa_not_registered";

// off はトグルが Off。通さない
export type StepUpVerdict = { readonly kind: "off" } | { readonly kind: "reject"; readonly reason: StepUpReject } | { readonly kind: "confirmed"; readonly extend: () => Promise<boolean> };

const reject = (reason: StepUpReject): StepUpVerdict => ({ kind: "reject", reason });

// ports が無い呼び手（追加認証を組んでいない関数）は、Off と同じに断る
export async function checkStepUp(principal: Principal, ports: StepUpPorts | undefined): Promise<StepUpVerdict> {
  if (principal.kind !== "human") return reject("human_only");
  if (ports === undefined || !(await ports.isOn(principal.userId))) return { kind: "off" };
  if (await ports.isBrowserConnected(principal)) return reject("browser_connected");
  const confirmation = await ports.confirmationOf(principal);
  if (confirmation !== null && ports.clock.epochMs() - confirmation.lastCriticalAtMs < STEP_UP_LIFETIME_MS) return { kind: "confirmed", extend: confirmation.extend };
  return reject((await ports.hasMethod(principal.userId)) ? "step_up_required" : "mfa_not_registered");
}
