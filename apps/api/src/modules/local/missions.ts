import type { OperationName } from "@nd-factory/contracts/operations";
import { hasUnsavedWork, type LocalInputRow, type SessionContainerRow, type UnsavedWork } from "@nd-factory/contracts/rows/local";
import { developerAgentOf, isSelf, type Principal } from "@nd-factory/core/auth";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey, parseId } from "@nd-factory/core/ids";
import { splitApprovalOf, type SplitProject } from "../decisions/split-approval.ts";
import { readMachine } from "../machines/rows.ts";
import { ownSessionOf } from "./consultations.ts";
import { isMissionRow, readContainer } from "./containers.ts";

// ミッションの証明（ミッションのセッションの AI）が呼ぶ、セッションの操作の決まり（docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）

/** 送り元のセッションの AI。ミッションの証明と、手元の Chrome のつないだタブの要求が当たる。本人の要求なら undefined、セッションが分からなければ null */
const senderSessionOf = (principal: Principal): Id<"ses"> | null | undefined => (principal.kind === "mission" ? principal.sessionId : developerAgentOf(principal)?.sessionId);

/** セッションの AI が送る文に付ける印。本人の要求なら空、送り元のセッションがもう無ければ null（印の無い文を残さないよう、送らずに断る） */
export async function missionSender({ principal, db, clock }: HandlerContext): Promise<Pick<LocalInputRow, "origin" | "from_session"> | null> {
  const sessionId = senderSessionOf(principal);
  if (sessionId === undefined || !isSelf(principal)) return {};
  const own = sessionId === null ? undefined : await ownSessionOf(db, principal.userId, sessionId);
  if (own?.short_id === undefined) return null;
  return { origin: "session_message", from_session: { session_id: own.session_id, short_id: own.short_id, request_id: newIdempotencyKey(clock) } };
}

/** 本人のセッション 1 つ。ほかの人のものと無いものは null */
async function ownContainer(db: Db, userId: Id<"usr">, item: { readonly machine_id: string; readonly session_id: string }): Promise<SessionContainerRow | null> {
  const [machineId, sessionId] = [parseId("mch", item.machine_id), parseId("ses", item.session_id)];
  const machine = machineId === null ? null : await readMachine(db, userId, machineId);
  return machine === null || machine.state === "deleted" || sessionId === null ? null : await readContainer(db, machine.machine_id, sessionId);
}

/**
 * 要素ごとに決める操作（missionClosed の when が per_item）の要素を、ミッションの証明に閉じるか。
 * 本人に見えないセッションは閉じずに通し、ハンドラーが無いときと同じ 404 で返す（403 で在ることを明かさない）
 */
export async function isMissionClosedItem(db: Db, name: OperationName, raw: unknown, userId: Id<"usr">): Promise<boolean> {
  const item = raw as { readonly machine_id: string; readonly session_id: string; readonly question_id?: string | null; readonly confirmed?: UnsavedWork };
  switch (name) {
    // 見られる人の範囲を変える確定は本人だけが行う（P2）。本人が移す範囲を承認していて、見られる人が変わらないものだけを通す
    case "projects.create":
      return (await splitApprovalOf(db, userId, raw as SplitProject)) === null;
    // 会社のドメインは AI の書き込みを止める値なので、AI に決めさせない
    case "connector_apps.create":
      return (raw as { readonly company_domains?: unknown }).company_domains !== undefined;
    // 問いへの答えは、人の答えとして届く
    case "local_inputs.create":
      return item.question_id !== null;
    // 開発のセッションのエディターと端末からは、承認を打てる
    case "session_editors.open":
    case "session_editors.close":
    case "session_editors.extend": {
      const row = await ownContainer(db, userId, item);
      return row !== null && !isMissionRow(row);
    }
    // 失う作業があると分かっているか、失うことを確かめたと示した削除。まだ数えていないものは通し、nd ランタイムが消す前に数えて、あれば消さずに知らせる
    case "session_containers.delete": {
      const row = await ownContainer(db, userId, item);
      return row !== null && [row.unsaved, item.confirmed].some((work) => work != null && hasUnsavedWork(work));
    }
    // 印だけを足して決まりを書いていない操作は閉じる
    default:
      return true;
  }
}
