import type { InputOrigin } from "@nd-factory/contracts/rows/local";
import type { MessageKey } from "../../i18n/translate.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import type { StatusBadgeProps } from "../../ui/status-badge.tsx";
import { isDelayed } from "./message-delay.ts";
import { isMessage, matchDelivered } from "./message-history.ts";
import type { LocalInput } from "./question-answer.tsx";

// 会話の流れに出す、画面から送った文の行（docs/nd-factory/detail/local-conversation.md の「送った文の行」）。
// 押した時点から会話に載った後まで、同じ鍵の 1 行のまま状態だけを移す。欄と時計に触れず、決まりだけを持つ

/** 押してから、送ったことが確定して一覧に出るまでの文。images は添えた画像の枚数、key は押した時点で決める行の鍵、inputId は確定するまで null */
export type Sending = { key: string; text: string; images: number; at: string; inputId: string | null };

/** 行に添える状態と、小さな注記（無ければ null） */
export type SentMark = { badge: StatusBadgeProps; note: MessageKey | null };

/** まだ会話に載っていない文の行。会話の末尾に並べる。images は添えた画像の枚数。origin は、nd-factory の仕組み（エージェント）が組んだ文の出所 */
type SentRow = { key: string; text: string; images: number; at: string; origin?: InputOrigin; mark: SentMark };

export type SentPlacement = {
  /** 会話に載った発言の単位の鍵から、その発言に添える鍵と状態を引く表 */
  byUnit: ReadonlyMap<string, { key: string; mark: SentMark }>;
  tail: readonly SentRow[];
};

/** keys は、この画面で送った文の ID から、押した時点で決めた行の鍵を引く表。確定した後も同じ鍵で描き、行を作り直さない */
export type SentContext = { now: number; working: boolean; stopped: boolean; delayReason: MessageKey; keys: ReadonlyMap<string, string> };

const SENDING: StatusBadgeProps = { tone: "pending", labelKey: "local.message.pending" };
// PC が受け取った文は送ったとし、会話ログに載ったら Claude が読んだとする
const BADGES = {
  pending: SENDING,
  claimed: { tone: "done", labelKey: "local.message.claimed" },
  delivered: { tone: "done", labelKey: "local.message.delivered" },
} as const satisfies Record<string, StatusBadgeProps>;

type Listed = LocalInput & { state: keyof typeof BADGES | "failed" };

const badgeOf = (input: Listed): StatusBadgeProps =>
  input.state === "failed" ? { tone: "failed", labelKey: input.failure === "not_delivered" ? "local.message.failedShort" : "local.message.unconfirmedShort" } : BADGES[input.state];

/**
 * 送った文を、会話に載った発言と、会話の末尾に並べる行に分ける。末尾には、終わっていない文・渡せなかった文と、最後に送った文で読んだが会話にまだ見えないものを並べる。
 * Claude がいつ読むかの注記は、末尾の最後の行に 1 回だけ添える
 */
export function placeSent(units: readonly DisplayUnit[], inputs: readonly LocalInput[], hasOlder: boolean, sending: Sending | null, context: SentContext): SentPlacement {
  const { byUnit, landed } = matchDelivered(units, inputs, hasOlder);
  const keyOf = (inputId: string): string => context.keys.get(inputId) ?? `sent:${inputId}`;
  const messages = inputs.filter(isMessage);
  const listed = messages.filter(
    (input, i): input is Listed => input.state !== "withdrawn" && !landed.has(input) && !(input.state === "delivered" && i < messages.length - 1),
  );
  const rows = listed.map((input) => ({ key: keyOf(input.input_id), text: input.answers.join("\n"), images: input.images?.length ?? 0, at: input.created_at, input }));
  // 確定するまでと、確定してから一覧に出るまでは、押した文をそのまま出す
  const waiting = sending !== null && !inputs.some((input) => input.input_id === sending.inputId) ? [{ key: sending.key, text: sending.text, images: sending.images, at: sending.at, input: null }] : [];
  const all = [...rows, ...waiting];
  // 注記は、最後の行がまだ読まれていないときだけ出す。前の行が目安の時間を過ぎていれば、その理由を先にする
  const noteOf = (input: Listed | null): MessageKey | null => {
    if (context.stopped || input?.state === "failed" || input?.state === "delivered") return null;
    if (rows.some((row) => isDelayed(row.input, context.now))) return context.delayReason;
    return context.working ? "local.message.delay.working" : null;
  };
  return {
    byUnit: new Map([...byUnit].map(([unitKey, input]) => [unitKey, { key: keyOf(input.input_id), mark: { badge: BADGES.delivered, note: null } }])),
    tail: all.map(({ key, text, images, at, input }, i) => ({
      key,
      text,
      images,
      at,
      ...(input?.origin === undefined ? {} : { origin: input.origin }),
      mark: { badge: input === null ? SENDING : badgeOf(input), note: i === all.length - 1 ? noteOf(input) : null },
    })),
  };
}
