import type { WithheldReason } from "./answerable.ts";
import type { FrontCandidate } from "./rows/local/front-watches.ts";
import { TRIAGE_WINDOW_MS } from "./triage-window.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の決まり。PC の側の値とサーバーがフロントへ返す値の食い違いを、いつ食い違いと決め、次に何をするかを、入出力の無い関数と表で持つ。
// 「人に出すべきか」は決めない。出さない理由は answerable.ts の withheldReasonOf が返し、ここは理由から待ってよい長さを引くだけにする。
// 対象を足すときは、FrontTarget を別のファイルに作って同じ関数へ渡す。ここには足さない

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** 自動の直し。material は資料を求め直す、pull は PR の値を読み直す、wake は PC を起こして取りに来させる、result は結果だけを送り直させる、waiting は待っている一覧を読み直させる、state は会話の状態を、queue は計画と実行を、変わっていなくても送り直させる */
export type FrontFix = "material" | "pull" | "wake" | "result" | "waiting" | "state" | "queue";

/** 理由 1 つの決まり */
export type FrontReasonRule = {
  /** 待ってよい長さ（ミリ秒）。null は上限が無い */
  readonly limit_ms: number | null;
  /** この理由の間は、ほかの理由の時間を進めない */
  readonly holds?: true;
  /** PR の先頭が変わったら数え直す */
  readonly per_head?: true;
  /** 自動の直し。無ければ、直さずに次の段へ進む */
  readonly fix?: FrontFix;
};

/** 照らす対象 1 つ */
export type FrontTarget = {
  readonly name: string;
  /** 照らす間隔（ミリ秒） */
  readonly every_ms: number;
  /** セッションが止まっている間も、両側の値を比べられる */
  readonly compares_stopped?: true;
  /** 理由ごとの決まり。ここに無い理由は、待ってよい長さを 0 とする */
  readonly reasons: Readonly<Record<string, FrontReasonRule>>;
};

// PC かセッションが動いていない間の理由。どの対象にも当たる
type HoldingReason = "offline" | "rested" | "container_stopped" | "paused" | "standby";
export const HOLDING: Readonly<Record<HoldingReason, FrontReasonRule>> = {
  // PC の接続が切れている
  offline: { limit_ms: HOUR, holds: true },
  // PC を持ち主が休ませている・止めている
  rested: { limit_ms: 24 * HOUR, holds: true },
  container_stopped: { limit_ms: 24 * HOUR, holds: true },
  paused: { limit_ms: 30 * 24 * HOUR, holds: true },
  // 待っているものがあれば自分で起きる。起きなければ、ほかの理由の上限が当たる
  standby: { limit_ms: null },
};

// 止まった実行だけが持つ理由は、承認・質問・検証依頼に当たらない。held は捌く者ごとに分ける
type RequestReason = Exclude<WithheldReason, "held" | "handed" | "blocked_by" | "other_machine"> | `held_${keyof typeof TRIAGE_WINDOW_MS}` | "request_missing";
const REQUEST: Readonly<Record<RequestReason, FrontReasonRule>> = {
  held_butler: { limit_ms: TRIAGE_WINDOW_MS.butler + 5 * MINUTE },
  held_organizer: { limit_ms: TRIAGE_WINDOW_MS.organizer + 5 * MINUTE },
  ci_pending: { limit_ms: 3 * HOUR, per_head: true, fix: "pull" },
  // 人が承認しない限り終わらない（#3671 の形）
  ci_pending_own: { limit_ms: 0, per_head: true, fix: "pull" },
  ci_failure: { limit_ms: 2 * HOUR, per_head: true, fix: "pull" },
  ci_none: { limit_ms: 30 * MINUTE, per_head: true, fix: "pull" },
  head_moved: { limit_ms: 30 * MINUTE, fix: "pull" },
  unreadable: { limit_ms: 30 * MINUTE, fix: "pull" },
  unconfirmed: { limit_ms: 30 * MINUTE },
  // サーバーは待っていないと見るが、PC は待っている
  settled: { limit_ms: 0 },
  not_waited: { limit_ms: 0 },
  // 依頼の行がまだ無い
  request_missing: { limit_ms: 5 * MINUTE, fix: "material" },
  // 別の形でフロントに出ている
  unregistered: { limit_ms: null },
  in_acceptance_test: { limit_ms: null },
};

// undelivered は渡す前、result_missing は渡した後で結果が無い、talk_held は文を待たせる理由（書きかけ・選択の表示など）がある
type TalkReason = "undelivered" | "result_missing" | "talk_held";
const TALK: Readonly<Record<TalkReason, FrontReasonRule>> = {
  undelivered: { limit_ms: 5 * MINUTE, fix: "wake" },
  // 渡し始めた文は会話に 2 度入るおそれがあるので、結果だけを求める
  result_missing: { limit_ms: 5 * MINUTE, fix: "result" },
  talk_held: { limit_ms: 24 * HOUR },
};

/** 5 分ごとに照らす対象 */
export const FRONT_TARGETS = {
  // 承認・質問・検証依頼。PC が待っているのに、フロントに出ていない
  request: { name: "request", every_ms: 5 * MINUTE, reasons: { ...HOLDING, ...REQUEST } },
  // 回答と依頼の文
  talk: { name: "talk", every_ms: 5 * MINUTE, reasons: { ...HOLDING, ...TALK } },
  // 済んだ依頼。PC は待っていないのに、一覧に残っている。依頼は閉じず、一覧を読み直させるだけにする
  settled_request: { name: "settled_request", every_ms: 5 * MINUTE, reasons: { ...HOLDING, still_listed: { limit_ms: 0, fix: "waiting" } } },
} as const satisfies Readonly<Record<string, FrontTarget>>;

/** 理由が入れ替わり続けても、合計がこの長さに達したら食い違いとする */
const SWAPPING_LIMIT_MS = 6 * HOUR;
/** 食い違いと決めるまでに、続けて上限を超える回数。送る途中の行き違いを数えないため */
const OVER_ROUNDS = 2;
/** 自動で直す回数の上限 */
const FIXES_MAX = 2;

const ruleOf = ({ reasons }: FrontTarget, reason: string): FrontReasonRule => (Object.hasOwn(reasons, reason) ? reasons[reason]! : { limit_ms: 0 });
// 入れ替わりの合計に数える理由か。それより長く待ってよい理由と、上限の無い理由は数えない
const isSwapping = ({ limit_ms, holds }: FrontReasonRule): boolean => holds !== true && limit_ms !== null && limit_ms <= SWAPPING_LIMIT_MS;

/** nd ランタイムの側の値と、サーバーの側の値。会話へ頼む文に書く。題・名前・文を入れない */
export type FrontSides = { readonly runtime: string; readonly server: string };
/** 照らした回に見えた、合わないもの 1 つ。head は PR の先頭（分からなければ省く）。sides は、理由の種類だけでは両側の値が分からない対象だけが持つ */
export type FrontSeen = Pick<FrontCandidate, "ref" | "session_id" | "reason" | "head"> & { readonly sides?: FrontSides };

/** 前の回から続く時間。isContinued は、同じ理由の続きか、止まる前の理由の続きか。resumes は、止まっている間だけ持つ、止めていた時間の続き */
type Elapsed = Pick<FrontCandidate, "reason_ms" | "total_ms" | "resumes"> & { readonly isContinued: boolean };

/** 前の回からの長さを、理由の続き方に合わせて足す。head は、この回に分かっている PR の先頭 */
function elapsedOf(target: FrontTarget, before: FrontCandidate, { reason }: FrontSeen, head: string | undefined, nowMs: number): Elapsed {
  const rule = ruleOf(target, reason);
  const beforeRule = ruleOf(target, before.reason);
  const passedMs = Math.min(Math.max(0, nowMs - Date.parse(before.counted_at)), 2 * target.every_ms);
  const kept = beforeRule.holds === true ? before.resumes : { reason: before.reason, reason_ms: before.reason_ms };
  const shared = {
    total_ms: before.total_ms + (isSwapping(beforeRule) && rule.holds !== true ? passedMs : 0),
    ...(rule.holds === true && kept !== undefined ? { resumes: kept } : {}),
  };
  const isRestarted = rule.per_head === true && before.head !== undefined && before.head !== head;
  if (!isRestarted && before.reason === reason) return { ...shared, reason_ms: before.reason_ms + passedMs, isContinued: true };
  // 別の理由へ移ったときの kept は前の理由なので、reason と同じになるのは、止まる前の理由へ戻ったときだけ
  if (!isRestarted && kept?.reason === reason) return { ...shared, reason_ms: kept.reason_ms, isContinued: true };
  return { ...shared, reason_ms: 0, isContinued: false };
}

/** 直した回数と、始め直し・頼み・知らせの印。食い違いは理由の種類でも見分けるので、別の理由になったら消して、やり直せるようにする */
function stepsOf({ fixes, restarted_at, asked, noticed_at }: FrontCandidate, isContinued: boolean): Pick<FrontCandidate, "fixes" | "restarted_at" | "asked" | "noticed_at"> {
  if (!isContinued) return { fixes: 0 };
  return { fixes, ...(restarted_at === undefined ? {} : { restarted_at }), ...(asked === undefined ? {} : { asked }), ...(noticed_at === undefined ? {} : { noticed_at }) };
}

/**
 * 合わないもの 1 つを、この回の分だけ数える。before は前の回の値で、初めて見たら null。
 * 前の回からの長さは間隔の 2 倍までを数える。それより長く空いたのは、PC の接続が切れて照らせなかった間だからである
 */
export function countFront(target: FrontTarget, before: FrontCandidate | null, seen: FrontSeen, nowMs: number): FrontCandidate {
  const now = new Date(nowMs).toISOString();
  const rule = ruleOf(target, seen.reason);
  const head = seen.head ?? before?.head;
  const ident = { target: target.name, ref: seen.ref, session_id: seen.session_id, reason: seen.reason, ...(head === undefined ? {} : { head }) };
  if (before === null) return { ...ident, first_seen_at: now, counted_at: now, reason_ms: 0, total_ms: 0, over_rounds: rule.limit_ms === 0 ? 1 : 0, fixes: 0 };

  const { isContinued, ...elapsed } = elapsedOf(target, before, seen, head, nowMs);
  const isReasonOver = rule.limit_ms !== null && elapsed.reason_ms >= rule.limit_ms;
  const isTotalOver = isSwapping(rule) && elapsed.total_ms >= SWAPPING_LIMIT_MS;
  return {
    ...ident,
    first_seen_at: before.first_seen_at,
    counted_at: now,
    ...elapsed,
    over_rounds: isReasonOver || isTotalOver ? Math.min(before.over_rounds + 1, OVER_ROUNDS) : 0,
    // 入れ替わりの合計で超えている間と、止まっている間は、同じものとして扱う
    ...stepsOf(before, isContinued || isTotalOver || rule.holds === true),
  };
}

/** 対象 1 つを読んだ結果。対象を足すときは、これを返す読み手を別のファイルに作る */
export type FrontView = {
  readonly target: FrontTarget;
  /** 今、合わないもの */
  readonly seen: readonly FrontSeen[];
  /** 前に見えた候補の今を、この回は読めなかったか。読めた候補が seen に無ければ、一致したとする */
  readonly isUnread: (held: Pick<FrontCandidate, "session_id" | "ref">) => boolean;
  /** 前に見えた候補の、比べる相手が無くなったか。直ったと数えずに外す。省けば、無くならない */
  readonly isGone?: (held: Pick<FrontCandidate, "session_id" | "ref">) => boolean;
};

/** PC かセッションが動いていない間の理由か */
export const isFrontHolding = (target: FrontTarget, reason: string): boolean => ruleOf(target, reason).holds === true;

/** 終わった会話を始め直してから、頼める会話が現れるのを待つ長さ（ミリ秒） */
export const FRONT_RESTART_WAIT_MS = 10 * MINUTE;

/** 始め直した会話が現れるのを待っているか */
export const isFrontRestarting = ({ restarted_at, asked, noticed_at }: FrontCandidate): boolean => restarted_at !== undefined && asked === undefined && noticed_at === undefined;

/** 食い違いと決めたか */
export const isFrontMismatch = ({ over_rounds }: FrontCandidate): boolean => over_rounds >= OVER_ROUNDS;

/**
 * 次にすること。fix は自動で直す、ask は会話へ 1 回頼む、notice は持ち主に 1 回知らせる、null は待つ（食い違いでないか、済ませた段の結果を待っている）。
 * 頼む会話が無いときに知らせへ進むのは、会話を探す側が決める。canFix が偽なら（直しを頼めない版の nd ランタイム）、直しを飛ばして次の段へ進む
 */
export function frontStepOf(target: FrontTarget, candidate: FrontCandidate, nowMs: number, canFix: (fix: FrontFix) => boolean = () => true): { readonly kind: "fix"; readonly fix: FrontFix } | { readonly kind: "ask" } | { readonly kind: "notice" } | null {
  const { reason, fixes, asked, noticed_at } = candidate;
  if (!isFrontMismatch(candidate) || noticed_at !== undefined) return null;
  if (asked !== undefined) return nowMs - Date.parse(asked.at) >= TRIAGE_WINDOW_MS[asked.to] ? { kind: "notice" } : null;
  const { fix } = ruleOf(target, reason);
  return fix !== undefined && fixes < FIXES_MAX && canFix(fix) ? { kind: "fix", fix } : { kind: "ask" };
}
