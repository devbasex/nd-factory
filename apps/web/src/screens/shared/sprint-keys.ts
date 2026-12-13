import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import type { MessageKey } from "../../i18n/translate.ts";

// スプリントの実行の場所と推論の使い方を表示するキー

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "sprints.get" }>;
type Sprint = Extract<ResultOf<GetOp>, { ok: true }>["item"];

export const PLACE_KEYS: Record<Sprint["place"], MessageKey> = {
  hosted: "screens.sprintDetail.places.hosted",
  machine: "screens.sprintDetail.places.machine",
};
export const INFERENCE_KEYS: Record<NonNullable<Sprint["inference"]>, MessageKey> = {
  managed: "screens.sprintDetail.inferences.managed",
  byok: "screens.sprintDetail.inferences.byok",
};
