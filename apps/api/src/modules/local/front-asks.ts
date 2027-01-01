import type { FrontSides, FrontTarget } from "@nd-factory/contracts/front-check";
import type { LocalInputRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { FrontCandidate } from "@nd-factory/contracts/rows/local/front-watches";
import type { Triager } from "@nd-factory/contracts/triage";
import { TRIAGE_WINDOW_MS } from "@nd-factory/contracts/triage-window";
import type { Clock } from "@nd-factory/core/clock";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { isClaudeEnded } from "./held-inputs.ts";
import { readInputs } from "./inputs.ts";
import { type AskAudit, askConversationWrites, talkOf, triagerConversationOf } from "./queue-asks.ts";
import { type ListedSessionRow, readContainerSessions } from "./rows.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の、直らない食い違いを会話へ頼む所。頼む会話を決め、頼む文を組む。行は書かず、書き込みを返す

/** 頼む会話の今。ended は会話だけが終わっていて始め直せる、waiting は終わったばかりで見分けられない、none は頼む会話が無い */
export type FrontTalk = { readonly kind: "talk"; readonly conversation: ListedSessionRow; readonly to: Triager } | { readonly kind: "ended" | "waiting" | "none" };

/** 頼む会話。オーガナイザーが動いていなければ、動いているバトラーにする。人が止めたか止めかけているセッションと待機モードのセッションは、始め直せるとしない */
export function frontTalkOf(session: SessionContainerRow, talks: readonly ListedSessionRow[], inputs: readonly LocalInputRow[], nowMs: number): FrontTalk {
  if (session.state !== "running" || session.instruction !== null) return { kind: "none" };
  const organizer = talkOf(session, talks, nowMs);
  // nd ランタイムが、オーガナイザーの端末で Claude Code が終わったのを確かめている
  const isConfirmed = isClaudeEnded(session, inputs);
  if (organizer !== null && organizer.state?.kind !== "ended" && !isConfirmed) return { kind: "talk", conversation: organizer, to: "organizer" };
  const butler = talkOf(session, talks, nowMs, "butler");
  // 閉じられない選択の表示で止まっている間は、文を受け取れない
  if (butler !== null && butler.state?.kind !== "ended" && butler.state?.terminal_waiting !== true) return { kind: "talk", conversation: butler, to: "butler" };
  if (organizer === null) return { kind: "none" };
  if (!isConfirmed && triagerConversationOf(session, talks, nowMs, "organizer") !== null) return { kind: "waiting" };
  const isHeldByPerson = typeof session.standby_at === "string" || session.moving_to !== undefined;
  return { kind: isHeldByPerson ? "none" : "ended" };
}

/** 頼む食い違い 1 つ */
export type FrontAsked = { readonly target: FrontTarget; readonly candidate: FrontCandidate; readonly sides?: FrontSides | undefined };

const TARGET_WORDS: Readonly<Record<string, string>> = {
  request: "承認・質問・検証依頼（指す値は資料の要約値）",
  talk: "回答か会話の文（指す値は回答か文の ID）",
  settled_request: "済んだ依頼（指す値は資料の要約値）",
  session: "セッションか会話の状態",
  queue: "計画と実行",
};

// 理由の種類だけで分かる、両側の値。ここに無い理由は、依頼をフロントに出さない理由である
const REASON_SIDES: Readonly<Record<string, FrontSides>> = {
  request_missing: { runtime: "待っている", server: "依頼の行が無い" },
  undelivered: { runtime: "受け取っていない", server: "まだ渡していない" },
  result_missing: { runtime: "結果を返していない", server: "渡し始めたか、渡し終えた" },
  talk_held: { runtime: "会話に渡していない", server: "待たせる理由がある" },
  still_listed: { runtime: "待っていない", server: "待っている依頼として一覧に残っている" },
};

/** 1 つの文に書く食い違いの数。残りは件数だけを書く */
const LINES_MAX = 10;
const HEAD = "nd ランタイムが持つ値と、サーバーがフロントへ返す値が食い違ったまま、自動では直りませんでした。";
const TAIL = "承認・回答・取り下げを代わりに行わないでください。依頼の中身と答えも変えないでください。";

function lineOf({ target, candidate, sides }: FrontAsked, nowMs: number): string {
  const { ref, reason, first_seen_at, fixes } = candidate;
  const { runtime, server } = sides ?? REASON_SIDES[reason] ?? { runtime: "待っている", server: "フロントに出していない" };
  const minutes = Math.floor((nowMs - Date.parse(first_seen_at)) / 60_000);
  return `- 対象: ${TARGET_WORDS[target.name] ?? target.name} ${ref}\n  nd ランタイムの側: ${runtime}\n  サーバーの側: ${server}\n  理由の種類: ${reason}（${String(minutes)} 分続いている。自動の直しは ${String(fixes)} 回試した）`;
}

/** 頼む文。同じセッションの同じ回の分を 1 つにまとめる */
function frontAskText(asked: readonly FrontAsked[], to: Triager, nowMs: number): string {
  const remaining = asked.length - LINES_MAX;
  const lines = [...asked.slice(0, LINES_MAX).map((one) => lineOf(one, nowMs)), ...(remaining > 0 ? [`- ほかに ${String(remaining)} 件`] : [])];
  return `${HEAD}\n${lines.join("\n")}\n\`nd-approvals\` を打つと、今の依頼と、フロントに出ていない理由を読めます。原因を調べ、直せるものだけを直してください。${TAIL}${String(TRIAGE_WINDOW_MS[to] / 60_000)} 分のうちに直らなければ、PC の持ち主に知らせます。`;
}

/** 照らしが頼んだ文の行か */
export const isFrontAsk = ({ origin, question_id, answers }: Pick<LocalInputRow, "origin" | "question_id" | "answers">): boolean => origin === "ask_conversation" && question_id === null && (answers[0] ?? "").startsWith(HEAD);

type FrontAsksInput = { readonly machineId: Id<"mch">; readonly sessions: readonly SessionContainerRow[]; readonly clock: Clock; readonly audit: AskAudit };

/** セッションごとの頼む会話を読み、頼む文の書き込みを組む口を返す */
export async function frontAsks(db: Db, { machineId, sessions, clock, audit }: FrontAsksInput): Promise<{ readonly talkOf: (session: SessionContainerRow) => FrontTalk; readonly writes: (talk: FrontTalk & { readonly kind: "talk" }, asked: readonly FrontAsked[]) => readonly TransactItem[] }> {
  const nowMs = clock.epochMs();
  const [talks, inputs] = await Promise.all([readContainerSessions(db, machineId, sessions.map(({ session_id }) => session_id)), readInputs(db, machineId, nowMs)]);
  return {
    talkOf: (session) => frontTalkOf(session, talks, inputs, nowMs),
    writes: ({ conversation, to }, asked) => askConversationWrites({ machineId, conversation, text: frontAskText(asked, to, nowMs), clock, audit }),
  };
}
