import { type approvalResponse, type HeartbeatResponse, WAITING_APPROVALS_MAX, type WaitingPlace } from "@nd-factory/contracts/machine-endpoint";
import { refusal } from "@nd-factory/contracts/refusal";
import type { ApprovalIntake, PlaceApprovals } from "@nd-factory/contracts/runtime-channel/sessions";
import type { z } from "zod";
import type { Refused } from "../approvals-status.ts";
import type { RefusalNotices } from "../refusal-notices.ts";
import { approvalKey } from "../session-approvals.ts";
import type { RunBase } from "./base.ts";
import type { Sessions } from "./sessions.ts";

// 承認ごとの、サーバーの受付の結果を覚え、コンテナの共有の場所に置き、断られた・待たせているものを出した側の会話へ知らせる
// （docs/nd-factory/detail/decisions.md の「登録していないリポジトリの承認」、#3493）

type ApprovalResponse = z.infer<typeof approvalResponse>;
type Sent = { readonly container_id: string; readonly digest: string };

/** 覚えている結果。closed は理由の無い `closed` を受けた、unclear は確かめられない。どちらもファイルに載せない */
type Known = Pick<ApprovalIntake, "reason" | "next"> & { readonly status: ApprovalIntake["status"] | "closed" | "unclear" };
const known = (status: Exclude<Known["status"], "held" | "refused">): Known => ({ status, reason: null, next: null });

type HeartbeatFacts = Pick<HeartbeatResponse, "approvals_wanted" | "approvals_held" | "approvals_held_remaining">;

/**
 * ハートビートで知らせた承認 1 つの、応答を受けた後の結果。isComplete は、応答が待たせている承認と求める承認の全部を載せているか。
 * 載せていない応答（前の版のサーバー・サーバーが読めなかった回・上限で切った一覧）に無いことは、受けられた証しにしない
 */
function afterHeartbeat(now: Known, held: Refused | undefined, isWanted: boolean, isComplete: boolean): Known {
  if (held !== undefined) return { status: "held", reason: held.reason, next: held.next };
  // サーバーに依頼の行が無い。断られたものは、次に送るまで断られたままにする
  if (isWanted) return now.status === "refused" || now.status === "closed" ? now : known("pending");
  if (isComplete) return known("accepted");
  return now.status === "pending" ? known("unclear") : now;
}

/** 承認ごとの受付の結果（メモリ）。起き直した後は、最初のハートビートの応答から組み直す */
function createIntakes() {
  const intakes = new Map<string, Known>();
  /** 起き直した後に、一度でもサーバーと照らしたか。照らすまでは、まだ送っていないとは言えない */
  let isChecked = false;
  const of = (container_id: string, digest: string): ApprovalIntake | undefined => {
    const found = intakes.get(approvalKey({ container_id, digest }));
    return found === undefined || found.status === "closed" || found.status === "unclear" ? undefined : { digest, status: found.status, reason: found.reason, next: found.next };
  };
  return {
    isChecked: (): boolean => isChecked,
    of,
    /** 待っている承認を読み直した。待たなくなったものを忘れ、新しいものを足す */
    waiting(places: readonly PlaceApprovals[]): void {
      const keys = new Set(places.flatMap(({ container_id, approvals }) => approvals.map(({ digest }) => approvalKey({ container_id, digest }))));
      for (const key of intakes.keys()) if (!keys.has(key)) intakes.delete(key);
      for (const key of keys) if (!intakes.has(key)) intakes.set(key, known(isChecked ? "pending" : "unclear"));
    },
    /** 承認を送った応答を受けた */
    answered(request: Sent, answer: ApprovalResponse): void {
      const result = "reason" in answer ? { status: answer.result, reason: answer.reason, next: answer.next } : known(answer.result === "recorded" ? "accepted" : "closed");
      intakes.set(approvalKey(request), result);
    },
    /** 承認を送って 4xx を受けた */
    rejected(request: Sent, failed: { status: number; reason: string }): void {
      const reason = refusal.shape.reason.safeParse(failed.reason).data ?? null;
      intakes.set(approvalKey(request), { status: "refused", reason, next: failed.status === 400 ? "fix" : "none" });
    },
    /** ハートビートで places を知らせ、応答を受けた */
    heartbeat(places: readonly WaitingPlace[], { approvals_wanted = [], approvals_held, approvals_held_remaining }: HeartbeatFacts): void {
      isChecked = true;
      const held = new Map(approvals_held?.map((one) => [approvalKey(one), one]));
      const wanted = new Set(approvals_wanted.map(approvalKey));
      const isComplete = approvals_held !== undefined && approvals_held_remaining === undefined && approvals_wanted.length < WAITING_APPROVALS_MAX;
      for (const { container_id, digests } of places) {
        for (const digest of digests) {
          const key = approvalKey({ container_id, digest });
          const now = intakes.get(key);
          // 送った後に待たなくなったものは、足し直さない
          if (now !== undefined) intakes.set(key, afterHeartbeat(now, held.get(key), wanted.has(key), isComplete));
        }
      }
    },
  };
}

export type ApprovalIntakesDeps = { readonly sessions: Pick<Sessions, "jobs" | "places">; readonly tellRefusal: RefusalNotices["tell"] };

export function createApprovalIntakes({ log, signal }: Pick<RunBase, "log" | "signal">, { sessions, tellRefusal }: ApprovalIntakesDeps) {
  const intakes = createIntakes();
  let places: readonly PlaceApprovals[] = [];
  /** コンテナごとの、最後に書けた受付の結果 */
  const written = new Map<string, string>();
  let isWriting = false;
  let isStale = false;

  /** 変わったコンテナの受付の結果を、まるごと書く。書けなければ、次に呼ばれたときにまた書く */
  const writeChanged = async (): Promise<void> => {
    const running = new Set((await sessions.places()).map(({ container_id }) => container_id));
    for (const { container_id: session_id, approvals: waiting } of places) {
      const approvals = waiting.flatMap(({ digest }) => intakes.of(session_id, digest) ?? []);
      const text = JSON.stringify(approvals);
      if (!running.has(session_id) || text === (written.get(session_id) ?? "[]")) continue;
      if (await sessions.jobs.write_approvals_status({ session_id, approvals })) written.set(session_id, text);
    }
  };
  /** 終わりは待たず、会話の送信を止めない。書いている間に変わったら、書き終えてからもう一度書く（古い中身で上書きしない） */
  const write = (): void => {
    isStale = true;
    // 起き直した後、サーバーと照らすまでは、前に書いたものを残す
    if (isWriting || !intakes.isChecked()) return;
    isWriting = true;
    void (async () => {
      while (isStale && signal?.aborted !== true) {
        isStale = false;
        await writeChanged();
      }
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("approval_triages_not_written", { reason: "status" });
      })
      .finally(() => {
        isWriting = false;
      });
  };

  let isTelling = false;
  /** 断られた・待たせている承認を、出した側の会話へ知らせる。知らせた印は知らせる部品が持つので、何度呼んでも 1 回だけ出る。置けなかったものは、次に呼ばれたときにまた試す */
  const tell = (): void => {
    if (isTelling) return;
    isTelling = true;
    void (async () => {
      for (const { container_id: sessionId, approvals } of places) {
        for (const { digest, issue, pr } of approvals) {
          const intake = intakes.of(sessionId, digest);
          if (intake?.status !== "held" && intake?.status !== "refused") continue;
          await tellRefusal({ sessionId, target: issue ?? pr ?? digest, content: digest, answer: { result: intake.status, reason: intake.reason, next: intake.next } });
        }
      }
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("approval_triages_not_written", { reason: "notice" });
      })
      .finally(() => {
        isTelling = false;
      });
  };

  return {
    of: intakes.of,
    /** 待っている承認を読み直した */
    waiting(found: readonly PlaceApprovals[]): void {
      places = found;
      intakes.waiting(found);
      // 無くなったコンテナの分は忘れる。同じ ID で作り直されたら、また書く
      for (const id of written.keys()) if (!found.some(({ container_id }) => container_id === id)) written.delete(id);
      write();
    },
    /** 承認を送った応答を受けた */
    answered(request: Sent, answer: ApprovalResponse): void {
      intakes.answered(request, answer);
      write();
      tell();
    },
    /** 承認を送って 4xx を受けた */
    rejected(request: Sent, failed: { status: number; reason: string }): void {
      intakes.rejected(request, failed);
      write();
      tell();
    },
    /** サーバーがハートビートを受けた。waiting は送った一覧（一時停止の間は無い）、response は応答（読めなければ null） */
    heartbeat(waiting: readonly WaitingPlace[] | undefined, response: HeartbeatFacts | null): void {
      if (waiting !== undefined && response !== null) intakes.heartbeat(waiting, response);
      write();
      tell();
    },
  };
}
