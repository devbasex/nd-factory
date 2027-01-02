import type { MFA_PHONE_OPERATIONS, MfaMethodKind } from "@nd-factory/contracts/rows/mfa";
import { createContext } from "react";
import type { ListRow } from "./operations.ts";

// 追加認証（docs/nd-factory/mfa.md の「フロント」）の差し込み口。断られた操作の側は、確かめるダイアログの中身を知らずに、本人の確認だけを頼む

/** 追加認証を通していないと断る理由。API の印 stepUp の判定（packages/core/src/step-up.ts）が返す */
const STEP_UP_REASONS = ["step_up_required", "mfa_not_registered", "browser_connected"] as const;
export type StepUpReason = (typeof STEP_UP_REASONS)[number];

export const isStepUpReason = (reason: string): reason is StepUpReason => (STEP_UP_REASONS as readonly string[]).includes(reason);

/** 追加認証を求める操作 */
export type StepUpOperation = (typeof MFA_PHONE_OPERATIONS)[number];

/** 本人の確認を頼む。断られた操作を送り直してよければ真、やめたら偽を返す */
export type StepUp = (asked: { readonly operation: StepUpOperation; readonly reason: StepUpReason }) => Promise<boolean>;

/** 確かめるダイアログを開く関数。トグル mfa が Off の間は null で、呼び手は断られた理由をそのまま出す */
export const StepUpContext = createContext<StepUp | null>(null);

export type MfaSummary = ListRow<"mfa_methods.list">;
export type MfaMethod = MfaSummary["methods"][number];

/** 設定の「多要素認証」が、同じダイアログで行う操作。終わったら真、やめたら偽を返す */
export type MfaTasks = {
  register(method: MfaMethodKind, methods: readonly MfaMethod[]): Promise<boolean>;
  renewCodes(methods: readonly MfaMethod[]): Promise<boolean>;
  /** 最後に受け取った一覧。確認済みの期限を含むので端末に置かず、つながらない間に設定を開き直したときのためにメモリにだけ持つ */
  readonly last: MfaSummary | null;
  keep(summary: MfaSummary): void;
};

export const MfaTasksContext = createContext<MfaTasks | null>(null);
