import { z } from "zod";
import { idOf } from "../../ids.ts";
import { SESSION_CARRY_RECIPIENTS_MAX } from "../../rows/local.ts";
import { CARRY_LIMITS, CARRY_PARTS, type CarryPart } from "../../session-carry.ts";
import { utcDateTime } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import { containerIdent, requestIntervalSeconds } from "./shared.ts";

const { self: selfCarry } = ownedBy("#2256");
const { self: selfCopy } = ownedBy("#2257");

export const SESSION_CARRIES_OPERATIONS = [
  // 起こす直前に、このマシンで動かしてよいかを確かめる。別の PC から移す準備の途中なら、同じトランザクションで元の PC の行を移動済みにする
  selfCarry("machine", "machine.session_carries.claim", "write", { auditKeys: ["machine_id", "session_id"] }),
  // 再開用のコピーの送り先を渡す・置き終えたことを受ける・受け取り先を渡す・受け取り終えたら消す。どのセッションの分かだけを残し、署名した URL は残さない
  selfCopy("machine", "machine.session_carries.create", "write", { auditKeys: ["machine_id", "session_id"] }),
  selfCopy("machine", "machine.session_carries.complete", "write", { auditKeys: ["machine_id", "session_id"] }),
  selfCopy("machine", "machine.session_carries.get", "write", { auditKeys: ["machine_id", "session_id"] }),
  selfCopy("machine", "machine.session_carries.settle", "write", { auditKeys: ["machine_id", "session_id"] }),
] as const;

// Claude Code を起こす直前の確かめ（docs/nd-factory/session-move.md の「2 台で動かさない守り」）。closed は、今の世代の始める指示でないか、移すのを取りやめたもの。
// closed か、答えが届かなければ起こさない。このマシンに無いセッションは 404 not_found
export const sessionCarryClaimRequest = z.strictObject(containerIdent);
export const sessionCarryClaimResponse = z.strictObject({ result: z.enum(["granted", "closed"]), request_interval_seconds: requestIntervalSeconds });

// ---- 再開用のコピーの受け渡し（#2257。docs/nd-factory/session-move.md の「コピーの受け渡し」） ----
// 送り先と受け取り先は、期限のある署名した URL で渡す。URL はログと操作の記録に書かない

// 暗号文は、圧縮した中身より宛先と区切りごとの印の分だけ大きい。その分を上限に足す
const CARRY_SEAL_BYTES = 1_000_000;
const carryPart = <const P extends CarryPart>(part: P) => ({
  ...containerIdent,
  part: z.literal(part),
  // 一覧の created_at と同じ値。世代と合わせて、コピー 1 つを見分ける
  created_at: utcDateTime,
  // 暗号文の大きさ。送り先は、ちょうどこの大きさだけを受ける
  bytes: z.int().min(1).max(CARRY_LIMITS.partBytes[part] + CARRY_SEAL_BYTES),
  // この分の一覧の omitted の数
  omitted: z.int().min(0),
});
// create（送り先を受け取る）と complete（置き終えた）は同じ中身を送る。最初の分を置き終えてから、後の分を送る。
// recipients はコピーを開ける、持ち主のほかの所有PC。ほかの人の PC か、無い PC があれば 404 not_found
export const sessionCarryPartRequest = z.discriminatedUnion("part", [
  z.strictObject({ ...carryPart("first"), recipients: z.array(idOf("mch")).min(1).max(SESSION_CARRY_RECIPIENTS_MAX) }),
  z.strictObject(carryPart("rest")),
]);
export type SessionCarryPartRequest = z.infer<typeof sessionCarryPartRequest>;
// closed は、停止中でなくなったか、古いか、もう置き終えたコピー。送らない
export const sessionCarryCreateResponse = z.discriminatedUnion("result", [
  // url へ、fields をこの順に載せた multipart/form-data の POST で送る。最後の欄 file に暗号文を入れる
  z.strictObject({ result: z.literal("ready"), url: z.url({ protocol: /^https$/ }), fields: z.array(z.strictObject({ name: z.string().min(1), value: z.string() })), expires_at: utcDateTime, request_interval_seconds: requestIntervalSeconds }),
  z.strictObject({ result: z.literal("closed"), request_interval_seconds: requestIntervalSeconds }),
]);
// closed は、送る間に停止中でなくなったなど、受けないコピー。置いた暗号文はサーバーが消す
export const sessionCarryCompleteResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });
// 移す先の PC が、自分の行の世代で求める
export const sessionCarryGetRequest = z.strictObject({ ...containerIdent, part: z.enum(CARRY_PARTS) });
export const sessionCarryGetResponse = z.discriminatedUnion("result", [
  // machine_id（元の PC）・generation・created_at は、一覧の同じ名前の項目と照らす
  z.strictObject({ result: z.literal("ready"), url: z.url({ protocol: /^https$/ }), bytes: z.int().min(1), machine_id: idOf("mch"), generation: z.int().min(1), created_at: utcDateTime, expires_at: utcDateTime, request_interval_seconds: requestIntervalSeconds }),
  // waiting は、元の PC が後の分をまだ置き終えていない
  z.strictObject({ result: z.enum(["waiting", "closed"]), request_interval_seconds: requestIntervalSeconds }),
]);
// 移す先の PC が、後の分まで受け取り終えた。サーバーはコピーの行と置き場の中身を消す。closed は、移す先でないか、後の分がまだ届いていない
export const sessionCarrySettleRequest = z.strictObject(containerIdent);
export const sessionCarrySettleResponse = z.strictObject({ result: z.enum(["settled", "closed"]), request_interval_seconds: requestIntervalSeconds });
