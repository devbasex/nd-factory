import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { ItemResult } from "@nd-factory/core/idempotency";
import type { StepUpReject } from "@nd-factory/core/step-up";
import { failed } from "../teams/rules.ts";

/** トグル mfa が Off のときの答え */
export const FLAG_OFF: HandlerOutput = { result: failed(FEATURE_DISABLED.status, FEATURE_DISABLED.code), writes: [] };

type Reason = StepUpReject | "code_invalid" | "phone_not_ready" | "not_found";

const STATUS: Partial<Record<Reason, number>> = { not_found: 404, phone_not_ready: 409 };

/** 書き込みの条件が外れたときの答え（HandlerOutput の conflicts） */
export const refusal = (reason: Reason) => ({ result: failed(STATUS[reason] ?? 403, reason) });

/** コードを受けない間の答え。until は、また受ける時刻。パスキーか控えのコードで通るまで受けないときは null */
export const codeLocked = (until: string | null): ItemResult => ({ ...failed(403, "code_locked"), locked_until: until });

/** 何も書かずに断る答え */
export const refused = (reason: Reason): HandlerOutput => ({ ...refusal(reason), writes: [] });
