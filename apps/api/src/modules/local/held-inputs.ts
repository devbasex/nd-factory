// 会話の文と問いへの答えを待たせている理由と、渡す期限の決まり（#3599。docs/nd-factory/detail/machine-messages.md の「文を待たせる理由」）。
// 行の読み書きは inputs.ts が、再開は session-containers/message-resumes.ts が持ち、ここは行から決めるだけにする
import { heldInput, type InputHeld, type LocalInputRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";

// 渡す前の入力を捨てるまで（秒）。手元の hook が答えを待つ長さと同じ
export const INPUT_TTL_SECONDS = 86_400;

// 一時停止中のセッションへの入力を渡す期限（秒）。長く一時停止しても、再開したときに渡せるようにする（docs/nd-factory/session-pause.md の「文と答え」）
export const PAUSED_INPUT_TTL_SECONDS = 30 * 86_400;

// 人が送った会話の文と、別のセッションから届いた文と、問いへの答えを、渡す期限の後も残す長さ（秒）。この間は「渡せなかった」として返す
const EXPIRED_KEEP_SECONDS = 7 * 86_400;

type Sent = Pick<LocalInputRow, "question_id" | "interrupt" | "origin" | "from_session">;

/** 会話の文か。問いへの答えと、応答の停止は当たらない */
const isMessage = ({ question_id, interrupt }: Pick<Sent, "question_id" | "interrupt">): boolean => question_id === null && interrupt !== true;

/** 人が送った会話の文か。仕組みが組んだ文と、別のセッションから届いた文は当たらない。止まっているセッションを再開してよいのは、この文と人の回答だけである */
export const isHumanMessage = (row: Sent): boolean => isMessage(row) && row.origin === undefined && row.from_session === undefined;

/** 人が答えた、問いへの答えか。開発者モードの接続の AI が代わりに答えたものは当たらない */
export const isHumanAnswer = (row: Pick<LocalInputRow, "question_id" | "by_agent">): boolean => row.question_id !== null && row.by_agent === undefined;

/** 入力の行の期限の列。人が送った会話の文と、別のセッションから届いた文と、問いへの答えは、渡す期限（deliver_by）を過ぎても行を残す */
export function expiryOf(row: Sent, nowMs: number, seconds: number = INPUT_TTL_SECONDS): Pick<LocalInputRow, "deliver_by" | "expire_at"> {
  const until = Math.floor(nowMs / 1000) + seconds;
  const isKept = isHumanMessage(row) || row.question_id !== null || (isMessage(row) && row.from_session !== undefined);
  return isKept ? { deliver_by: until, expire_at: until + EXPIRED_KEEP_SECONDS } : { expire_at: until };
}

/**
 * 渡す期限を今の時刻と照らした行。過ぎていれば「渡せなかった」に替え、過ぎていなければ同じ object を返す。書き込まないので、PC がつながっていなくても働く。
 * 渡し始めた後に過ぎた文は、届いたか確かめられない
 */
export function settledInput(row: LocalInputRow, nowMs: number): LocalInputRow {
  if (row.deliver_by === undefined || row.deliver_by * 1000 > nowMs) return row;
  if (row.state === "pending") return { ...row, state: "failed", failure: "not_delivered", cause: "wait_expired" };
  return row.state === "claimed" ? { ...row, state: "failed", failure: "unconfirmed" } : row;
}

type Session = Pick<SessionContainerRow, "session_id" | "state" | "problem" | "resumed_at" | "restart_at" | "resume_wanted_at" | "resume_answered_at" | "moving_to">;

// nd ランタイムが知らせた理由。最後の再開より前に知らせたものは、もう当たらない
const reportedOf = ({ held, held_at }: LocalInputRow, session: Session | null): InputHeld | undefined => (held_at !== undefined && held_at > (session?.resumed_at ?? "") ? held : undefined);

/** コンテナは動いているが Claude Code だけが終わったと、nd ランタイムが知らせているか。inputs は同じマシンの入力 */
export const isClaudeEnded = (session: Session, inputs: readonly LocalInputRow[]): boolean =>
  session.state === "running" && inputs.some((row) => row.container_id === session.session_id && row.state === "pending" && reportedOf(row, session)?.reason === "session_stopped");

/** 人の文か回答が、止まった後か PC がつながった後の再開を求めているか */
export const isResumeWanted = (session: Pick<SessionContainerRow, "resume_wanted_at" | "resume_answered_at">): boolean => session.resume_wanted_at !== undefined || session.resume_answered_at !== undefined;

/**
 * 渡す前の入力を待たせている理由。問いへの答えには、nd ランタイムが知らせた理由だけを返す（セッションが止まると、問いも閉じる）。session は、文を渡す先のセッション（開発コンテナの会話なら null）。
 * 一時停止と PC の不在は、フロントがセッションとマシンの状態から出すので返さない。PC が戻れば再開する文（resume_wanted_at）も同じ
 */
export function heldOf(row: LocalInputRow, session: Session | null): InputHeld | undefined {
  if (row.state !== "pending" || row.interrupt === true) return undefined;
  if (row.question_id !== null) return row.held;
  const stopped = heldInput(isHumanMessage(row) && session?.problem?.code === "resume_refused" ? "resume_refused" : "session_stopped");
  switch (session?.state) {
    case undefined:
    case "running": {
      const reported = reportedOf(row, session);
      return reported?.reason === "session_stopped" ? stopped : reported;
    }
    case "resuming":
      return heldInput("session_resuming");
    case "stopping":
      return session?.restart_at === undefined && !isResumeWanted(session) ? undefined : heldInput("session_resuming");
    case "stopped":
    case "failed":
      return !isResumeWanted(session) && session?.moving_to === undefined ? stopped : undefined;
    default:
      return undefined;
  }
}
