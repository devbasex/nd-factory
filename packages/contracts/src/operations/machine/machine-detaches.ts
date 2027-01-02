import { z } from "zod";
import { capacity } from "../../capacity.ts";
import { uuid } from "../../rows/common.ts";
import { DETACH_CHANGES_MAX, detachAnswer, detachChanges, detachFailure, detachRelistCause } from "../../rows/local/machine-detaches.ts";
import { ownedBy } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#2815");

export const MACHINE_DETACHES_OPERATIONS = [
  // 切り離しの進みと変更の一覧を送る。PC から消す前に、自分の登録の解除を頼む
  self("machine", "machine.detach_changes.update", "write"),
  self("machine", "machine.registrations.delete", "write"),
] as const;

// ---- つながっている PC の切り離し（#2815。docs/nd-factory/detail/pc-stops.md の「つながっている PC の切り離しの受け渡し」） ----

/** ハートビートの応答で渡す切り離しの指示。切り離しが続く間は毎回載せる。answers は選んだ答えと確かめた数の全部で、まだ受けていなければ null */
export const detachWanted = z.object({ detach_id: uuid, answers: z.array(detachAnswer).max(DETACH_CHANGES_MAX).nullable() });
export type DetachWanted = z.infer<typeof detachWanted>;

/** choosing は止めて数えた一覧の全部、saving は答えのとおりに残し始める、failed は一覧を作れなかった。capacity は too_many_changes の今の値・上限・減らし方で、前の版の nd ランタイムは送らない */
export const detachChangesUpdateRequest = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("choosing"), detach_id: uuid, changes: detachChanges, problem: detachRelistCause.nullable() }),
  z.strictObject({ phase: z.literal("saving"), detach_id: uuid }),
  z.strictObject({ phase: z.literal("failed"), detach_id: uuid, problem: detachFailure, capacity: capacity.optional() }),
]);
export type DetachChangesUpdateRequest = z.infer<typeof detachChangesUpdateRequest>;
/** refused は、この切り離しがもう無い（利用者が戻した・始め直した）か、答えを待つ所へ戻っている。PC は、saving に recorded が返るまで何も残さず、何も消さない */
export const detachChangesUpdateResponse = z.strictObject({ result: z.enum(["recorded", "refused"]), request_interval_seconds: requestIntervalSeconds });
export type DetachChangesUpdateResponse = z.infer<typeof detachChangesUpdateResponse>;

/** 要求を出した PC 自身の登録を解除する。解除した後の要求は 401 machine_deleted なので、送り直してこれが返れば解除できている */
export const registrationDeleteRequest = z.strictObject({});
export const registrationDeleteResponse = z.strictObject({ result: z.literal("deleted"), request_interval_seconds: requestIntervalSeconds });
