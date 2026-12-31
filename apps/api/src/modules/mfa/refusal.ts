import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { ItemResult } from "@nd-factory/core/idempotency";
import type { StepUpReject } from "@nd-factory/core/step-up";
import { failed } from "../teams/rules.ts";

/** 処理をまだ作っていない操作の答え。トグルを On にされても、通さずに断る（#3499） */
export const UNBUILT: HandlerOutput = { result: failed(FEATURE_DISABLED.status, FEATURE_DISABLED.code), writes: [] };

type Reason = StepUpReject | "code_invalid" | "mfa_method_limit" | "not_found";

const statusOf = (reason: Reason): number => (reason === "mfa_method_limit" ? 409 : reason === "not_found" ? 404 : 403);

/** 書き込みの条件が外れたときの答え（HandlerOutput の conflicts） */
export const refusal = (reason: Reason) => ({ result: failed(statusOf(reason), reason) });

/** コードを受けない間の答え。until は、また受ける時刻。パスキーか控えのコードで通るまで受けないときは null */
export const codeLocked = (until: string | null): ItemResult => ({ ...failed(403, "code_locked"), locked_until: until });

/** 何も書かずに断る答え */
export const refused = (reason: Reason): HandlerOutput => ({ ...refusal(reason), writes: [] });
