import type { InputOrigin } from "@nd-factory/contracts/rows/local";
import { hasNews, readSecretsNotice, type SecretsNotice } from "@nd-factory/contracts/secrets-notice";
import { isNoReplyNotice } from "@nd-factory/contracts/triage";
import type { MessageKey } from "../../i18n/translate.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import type { StatusBadgeProps } from "../../ui/status-badge.tsx";
import { isDelayed } from "./message-delay.ts";
import { isMessage, loadedSince, matchDelivered, typedTextOf } from "./message-history.ts";
import type { LocalInput } from "./question-answer.tsx";

// 会話の流れに出す、フロントから送った文の行（docs/nd-factory/detail/local-conversation.md の「送った文の行」）。
// 押した時点から会話に載った後まで、同じ鍵の 1 行のまま状態だけを移す。欄と時計に触れず、決まりだけを持つ

/** 押してから、送ったことが確定して一覧に出るまでの文。images は添えた画像の枚数、key は押した時点で決める行の鍵、inputId は確定するまで null */
export type Sending = { key: string; text: string; images: number; at: string; inputId: string | null };

/** 行に添える状態と、小さな注記（無ければ null） */
export type SentMark = { badge: StatusBadgeProps; note: MessageKey | null };

/**
 * まだ会話に載っていない文の行。並べる位置は arrangeFlow が決める。images は添えた画像の枚数。origin は、nd-factory の仕組み（エージェント）が組んだ文の出所。
 * fromSession は、別のセッションから届いた文の送り元の番号。
 * notice は、シークレットを渡した知らせのうち人に見せるもの。発言として出さず、1 行にたたむ。
 * inputId は一覧に出た文の ID（押した直後で一覧に出ていなければ null）。read は、Claude が読んだ（会話ログに載った）のに、読み込んだ会話の発言に当てられない文
 */
export type SentRow = { key: string; text: string; images: number; at: string; origin?: InputOrigin; fromSession?: number; notice?: SecretsNotice; inputId: string | null; read: boolean; mark: SentMark };

export type SentPlacement = {
  /** 会話に載った発言の単位の鍵から、その発言に添える鍵と状態を引く表。text は、会話ログの文が打った文と違うときだけ持つ、打ったとおりの文（#1418） */
  byUnit: ReadonlyMap<string, { key: string; mark: SentMark; text?: string }>;
  tail: readonly SentRow[];
};

/** held は、セッションの一時停止で再開まで待たせているか。keys は、このページで送った文の ID から、押した時点で決めた行の鍵を引く表。確定した後も同じ鍵で描き、行を作り直さない */
export type SentContext = { now: number; working: boolean; stopped: boolean; held: boolean; delayReason: MessageKey; keys: ReadonlyMap<string, string> };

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

const isUndeliveredNotice = (input: LocalInput): boolean => input.origin === "secrets_given" && input.state === "failed";

/** シークレットを渡した知らせのうち、人に見せるもの。AI に渡せなかった知らせは、人の対処が要る CLI の名前だけを残す（#2043） */
const noticeOf = (input: LocalInput): SecretsNotice | null => {
  const notice = input.origin === "secrets_given" ? readSecretsNotice(input.answers.join("\n")) : null;
  return notice !== null && isUndeliveredNotice(input) ? { ...notice, names: [] } : notice;
};

/**
 * 送った文を、会話に載った発言と、会話に載っていない行（tail）に分ける。tail は、終わっていない文・渡せなかった文と、最後に送った文で読んだが会話にまだ見えないもの。
 * 渡せなかった文は送った時刻の位置に並べるので、読み込んだ会話より前に送ったものは、その前の会話を読み込むまで入れない（#3592）。
 * Claude がいつ読むかの注記は、最後の行に 1 回だけ添える。シークレットを渡した知らせの行には添えず、渡し直しただけの知らせは並べない。
 * AI に渡せなかった知らせは、人にできることが無いので、入れられなかった CLI があるときだけ並べる（#2043）
 */
export function placeSent(units: readonly DisplayUnit[], inputs: readonly LocalInput[], hasOlder: boolean, sending: Sending | null, context: SentContext): SentPlacement {
  const { byUnit, landed } = matchDelivered(units, inputs, hasOlder);
  const unitTexts = new Map(units.flatMap((unit) => (unit.kind === "human" ? [[unit.key, unit.text] as const] : [])));
  const keyOf = (inputId: string): string => context.keys.get(inputId) ?? `sent:${inputId}`;
  const messages = inputs.filter(isMessage);
  const since = loadedSince(units, hasOlder);
  const isUnloaded = (input: LocalInput): boolean => input.state === "failed" && since !== null && Date.parse(input.created_at) < since;
  const listed = messages.filter(
    (input, i): input is Listed => input.state !== "withdrawn" && !landed.has(input) && !isUnloaded(input) && !(input.state === "delivered" && i < messages.length - 1),
  );
  const rows = listed.flatMap((input) => {
    const notice = noticeOf(input);
    if (isUndeliveredNotice(input) && notice === null) return [];
    if (notice !== null && !hasNews(notice)) return [];
    return [{ key: keyOf(input.input_id), text: input.answers.join("\n"), images: input.images?.length ?? 0, at: input.created_at, input, notice }];
  });
  // 確定するまでと、確定してから一覧に出るまでは、押した文をそのまま出す
  const waiting = sending !== null && !inputs.some((input) => input.input_id === sending.inputId) ? [{ key: sending.key, text: sending.text, images: sending.images, at: sending.at, input: null, notice: null }] : [];
  const all = [...rows, ...waiting];
  const noted = all.findLastIndex((row) => row.notice === null);
  // 注記は、最後の行がまだ読まれていないときだけ出す。前の行が目安の時間を過ぎていれば、その理由を先にする
  const noteOf = (input: Listed | null): MessageKey | null => {
    if (context.stopped || input?.state === "failed" || input?.state === "delivered") return null;
    // 一時停止の間は、待っても渡らないので、目安の時間を待たずに理由を出す
    if (context.held || rows.some((row) => isDelayed(row.input, context.now))) return context.delayReason;
    return context.working ? "local.message.delay.working" : null;
  };
  return {
    byUnit: new Map(
      [...byUnit].map(([unitKey, input]) => {
        const logged = unitTexts.get(unitKey) ?? "";
        const typed = typedTextOf(logged, input);
        return [unitKey, { key: keyOf(input.input_id), mark: { badge: BADGES.delivered, note: null }, ...(typed === logged ? {} : { text: typed }) }];
      }),
    ),
    tail: all.map(({ key, text, images, at, input, notice }, i) => ({
      key,
      text,
      images,
      at,
      ...(input?.origin === undefined ? {} : { origin: input.origin }),
      ...(input?.from_short_id === undefined ? {} : { fromSession: input.from_short_id }),
      ...(notice === null ? {} : { notice }),
      inputId: input?.input_id ?? null,
      read: input?.state === "delivered",
      mark: { badge: input === null ? SENDING : badgeOf(input), note: i === noted ? noteOf(input) : null },
    })),
  };
}

const atOf = (unit: DisplayUnit): number | null => ("at" in unit && unit.at !== null ? Date.parse(unit.at) : null);

/** 会話の流れの 1 項目。会話の単位か、送った文の行か、1 行にまとめた、渡せなかった知らせ（送った順に 1 つ以上） */
export type FlowItem = { unit: DisplayUnit } | { row: SentRow } | { notices: readonly [SentRow, ...SentRow[]] };

const isFailed = (row: SentRow): boolean => row.mark.badge.tone === "failed";

// 仕組みが組んだ、返事の要らない知らせが渡せなかった行。人の文と、別のセッションから届いた文は、同じ語があっても当てない
const isFailedNotice = (row: SentRow): boolean => isFailed(row) && row.origin !== undefined && row.origin !== "session_message" && isNoReplyNotice(row.text);

/** 続けて並んだ、渡せなかった知らせを 1 項目にまとめる */
function foldNotices(items: readonly FlowItem[]): FlowItem[] {
  const folded: FlowItem[] = [];
  for (const item of items) {
    const last = folded.at(-1);
    if (!("row" in item) || !isFailedNotice(item.row)) folded.push(item);
    else if (last !== undefined && "notices" in last) folded[folded.length - 1] = { notices: [...last.notices, item.row] };
    else folded.push({ notices: [item.row] });
  }
  return folded;
}

/**
 * 会話の単位と送った文の行を、会話の流れの順に並べる。送った文の行は末尾に並べる。
 * ただし、Claude が読んだのに発言に当てられない文（read）は、送った時刻より後の最初の単位の前に置き、その後の答えより下に出さない（#1272）。
 * 渡せなかった文も、会話の末尾に残り続けて新しい発言を隠さないよう、同じ位置に置く（#2043・#3592）。
 * misplaced は、読んだのに末尾より前に置いた行。会話ログとの照合が外れたことを、呼ぶ側がログに残すために返す
 */
export function arrangeFlow(units: readonly DisplayUnit[], rows: readonly SentRow[]): { items: readonly FlowItem[]; misplaced: readonly SentRow[] } {
  const before = new Map<number, SentRow[]>();
  const tail: SentRow[] = [];
  for (const row of rows) {
    const sentAt = Date.parse(row.at);
    const at = row.read || isFailed(row) ? units.findIndex((unit) => (atOf(unit) ?? -Infinity) > sentAt) : -1;
    if (at === -1) tail.push(row);
    else before.set(at, [...(before.get(at) ?? []), row]);
  }
  const items = units.flatMap((unit, i): FlowItem[] => [...(before.get(i) ?? []).map((row) => ({ row })), { unit }]);
  return { items: foldNotices([...items, ...tail.map((row) => ({ row }))]), misplaced: [...before.values()].flat().filter((row) => row.read) };
}
