import { z } from "zod";
import { idOf } from "../../ids.ts";
import { uuid } from "../../rows/common.ts";
import { INPUT_ANSWER_MAX, sessionName, sessionNumber } from "../../rows/local.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#1983");

export const SESSION_MESSAGES_OPERATIONS = [
  // ミッションのセッションのオーガナイザーが、同じ持ち主の別のセッションのオーガナイザーへ文を送る。どのセッションからどのセッションへ送ったかを残し、文は残さない
  self("machine", "machine.session_messages.create", "write", { auditKeys: ["machine_id", "session_id", "to_session_id", "input_id"] }),
  // 送った文が渡ったかを読む。成功した読み取りは記録に残さない
  self("machine", "machine.session_messages.get", "write", { ...PERIODIC, auditKeys: ["machine_id", "session_id"] }),
] as const;

// ---- 別のセッションへ指示を送る（#1983。session-messages.md） ----

// session_id は送り元のセッション。送り先は短いセッション ID の番号で指し、to_name は送り元が見ている送り先の名前（名前が無ければ null）で、今の名前と照らす。
// request_id は送り元が文ごとに決め、送り直しても変えない
export const sessionMessageRequest = z.strictObject({ request_id: uuid, session_id: idOf("ses"), to_short_id: sessionNumber, to_name: sessionName.nullable(), text: z.string().trim().min(1).max(INPUT_ANSWER_MAX) });
export type SessionMessageRequest = z.infer<typeof sessionMessageRequest>;
// 断る理由。not_mission は送り元が動いていないか、送り元と送り先のどちらもミッションのセッションでない、not_found は無い番号（ほかの人のセッションも同じ）、same_session は送り元と同じ、
// name_mismatch は名前が違う、not_running は削除の途中でもう戻らない（止まっているだけなら断らずに待たせる）、no_organizer はオーガナイザーの会話が無い
export const sessionMessageRefusal = z.enum(["not_mission", "not_found", "same_session", "name_mismatch", "not_running", "no_organizer"]);
export type SessionMessageRefusal = z.infer<typeof sessionMessageRefusal>;
// accepted は、渡す前の入力として残した（まだ届いていない）
export const sessionMessageResponse = z.strictObject({
  result: z.discriminatedUnion("result", [z.strictObject({ result: z.literal("accepted"), input_id: idOf("inp") }), z.strictObject({ result: z.literal("refused"), reason: sessionMessageRefusal })]),
  request_interval_seconds: requestIntervalSeconds,
});
export type SessionMessageResponse = z.infer<typeof sessionMessageResponse>;

// 送った文 1 つが渡ったか（machine.session_messages.get）。session_id は読むセッションで、request_id は送ったときの依頼の ID。
// waiting は渡す前か渡している途中、not_delivered は届いていないと確か、unconfirmed は渡ったか分からない、withdrawn は取り下げた。
// unknown は、そのセッションが送った文に無い（ほかのセッションが送った文・期限で消えた文も同じ）
export const sessionMessageStatusRequest = z.strictObject({ request_id: uuid, session_id: idOf("ses") });
export type SessionMessageStatusRequest = z.infer<typeof sessionMessageStatusRequest>;
export const sessionMessageStatus = z.enum(["waiting", "delivered", "not_delivered", "unconfirmed", "withdrawn", "unknown"]);
export type SessionMessageStatus = z.infer<typeof sessionMessageStatus>;
export const sessionMessageStatusResponse = z.strictObject({ status: sessionMessageStatus, request_interval_seconds: requestIntervalSeconds });
