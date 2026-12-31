import { z } from "zod";
import { idOf } from "../../ids.ts";
import { refusal } from "../../refusal.ts";
import { sha256Hex } from "../../rows/common.ts";
import { handoffBody, handoffFacts, handoffName, SESSION_HANDOFFS_MAX } from "../../rows/local.ts";
import { githubRepo } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import { containerIdent, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#1162");

export const SESSION_HANDOFFS_OPERATIONS = [
  self("machine", "machine.session_handoffs.create", "write", { auditKeys: ["machine_id", "session_id"] }),
  // どのセッションの引継ぎ文書を、どのセッションへ渡したかを、操作の記録に残す。本文は残さない
  self("machine", "machine.session_handoffs.get", "write", { auditKeys: ["machine_id", "session_id", "from_session_id", "name"] }),
] as const;

// ---- 前のセッションから続ける（#1162。session-handoffs.md の「写しの決まり」） ----

// セッション 1 つの引継ぎ文書の写しの一覧。同じ SHA-256 のものは書かない。相談のセッションの分は受けない。
// 今の全部なら、載っていない名前の写しは消す。上限で切ったか、読めないものがあって全部でなければ complete に false を付け、サーバーは載っていない写しを残す。
// 印の無い一覧（前の版が送るものを含む）は、全部とみなす（#3655）
export const sessionHandoffDocument = z.strictObject({ ...handoffFacts.shape, body: handoffBody, sha256: sha256Hex });
export type SessionHandoffDocument = z.infer<typeof sessionHandoffDocument>;
export const sessionHandoffsRequest = z.strictObject({ session_id: idOf("ses"), handoffs: z.array(sessionHandoffDocument).max(SESSION_HANDOFFS_MAX), complete: z.literal(false).optional() });
// closed は、このマシンに無いセッションか、写さないセッション（相談）の写し。何も書かない。
// reduced は、プロジェクトに登録していないリポジトリの文書の写しを残さなかった。detail は残さなかった数、unregistered はその文書の名前。ほかの文書は書いてある。
// 使える機能 handoff_refusals を知らせない版は読めないので、API は知らせる版にだけ返す（#3655）
export const sessionHandoffsResponse = z.discriminatedUnion("result", [
  z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds }),
  refusal.extend({ result: refusal.shape.result.extract(["reduced"]), unregistered: z.array(handoffName).min(1).max(SESSION_HANDOFFS_MAX), request_interval_seconds: requestIntervalSeconds }),
]);

// 始める途中のセッション 1 つの、選ばれた引継ぎ文書の受け取り
export const sessionHandoffGetRequest = z.strictObject(containerIdent);
// 渡せなければ null。理由を返さない
export const sessionHandoffGetResponse = z.strictObject({ handoff: z.strictObject({ repository: githubRepo, name: handoffName, body: handoffBody, sha256: sha256Hex }).nullable(), request_interval_seconds: requestIntervalSeconds });
