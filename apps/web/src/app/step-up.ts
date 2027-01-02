import { createContext } from "react";

// 追加認証（docs/nd-factory/mfa.md の「フロント」）の差し込み口。断られた操作の側は、確かめるダイアログの中身を知らずに、本人の確認だけを頼む

/** 追加認証を通していないと断る理由。API の印 stepUp の判定（packages/core/src/step-up.ts）が返す */
const STEP_UP_REASONS = ["step_up_required", "mfa_not_registered", "browser_connected"] as const;
type StepUpReason = (typeof STEP_UP_REASONS)[number];

export const isStepUpReason = (reason: string): reason is StepUpReason => (STEP_UP_REASONS as readonly string[]).includes(reason);

/** 本人の確認を頼む。断られた操作を送り直してよければ真、やめたら偽を返す */
export type StepUp = (asked: { readonly operation: "secret_values.get"; readonly reason: StepUpReason }) => Promise<boolean>;

/** 確かめるダイアログを開く関数。ダイアログ（#3717）がまだ無い間は null で、呼び手は断られた理由をそのまま出す */
export const StepUpContext = createContext<StepUp | null>(null);
