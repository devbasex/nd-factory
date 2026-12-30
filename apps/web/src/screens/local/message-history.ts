import { landingForm } from "@nd-factory/contracts/hook-notice";
import { splitImageLines } from "@nd-factory/contracts/image-lines";
import { isNoReplyNotice } from "@nd-factory/contracts/triage";
import type { ListRow } from "../../app/operations.ts";
import type { DisplayUnit } from "../../transcript/types.ts";

// 入力の履歴（docs/nd-factory/detail/local-conversation.md の「入力の履歴」）と、渡した文が会話に載ったかの照合。欄と時計に触れず、決まりだけを持つ

type SentInput = Pick<ListRow<"local_inputs.list">, "question_id" | "answers" | "images" | "interrupt" | "origin" | "state" | "created_at">;

// 人が応答を止めたときに、Claude Code が人の発言の形で書く行。人が送った文ではない
const INTERRUPTED = "[Request interrupted by user";

/** 会話の行は PC の時計、送った時刻はサーバーの時計で付く。マシンの要求に許すずれ（5 分）まで、行が先に見えても照合する */
const CLOCK_SKEW_MS = 300_000;

const textOf = (input: SentInput): string => input.answers.join("\n");

// 照らすときの文の形。改行の形と、行の終わりと文の前後の空白の違いと、Claude Code が足す \ では外さない（#1418）
const matchKey = (text: string): string =>
  landingForm(text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();

// 会話に載った文と、後ろに添えた画像の枚数
const sentOf = (content: string): { text: string; images: number } => {
  const { text, paths } = splitImageLines(content);
  return { text: matchKey(text), images: paths.length };
};

// PC が受け取った文（claimed）は、渡したことを確かめる前に会話ログに載り、フロントに届くことがある（#1198）。渡したとした文（delivered）と同じく照らす
const HANDED: ReadonlySet<SentInput["state"]> = new Set(["claimed", "delivered"]);

/**
 * 会話に載った発言の文を、当てた文の打ったとおりの形にする。会話ログの文は Claude Code が書き換えていることがある（#1418）。
 * 後ろに添えた画像の行は、会話ログのものを残す
 */
export const typedTextOf = (unitText: string, input: SentInput): string => textOf(input) + unitText.slice(splitImageLines(unitText).text.length);

/** フロントから送った文か（問いへの答えと、応答の停止を除く） */
export const isMessage = (input: SentInput): boolean => input.question_id === null && input.interrupt !== true;

/** 欄の上の行と、取り消し・止める操作の対象にする文か。人の文でも対処を頼む文でもない、シークレットを渡した知らせと、返事の要らない知らせを除く（#3601） */
export const isActionable = (input: SentInput): boolean => isMessage(input) && input.origin !== "secrets_given" && !isNoReplyNotice(input);

/** まだ読み込んでいない前の会話があるとき、読み込んだ会話の始まりの時刻。前の会話が無いか、時刻が分からなければ null */
export function loadedSince(units: readonly DisplayUnit[], hasOlder: boolean): number | null {
  const first = hasOlder ? units.map((unit) => ("at" in unit ? unit.at : null)).find((at) => at !== null) : undefined;
  return first === undefined ? null : Date.parse(first);
}

/**
 * PC が受け取った文と渡した文（送った順）を、読み込んだ会話の発言と 1 対 1 で照らす。同じ中身の文は、先に送ったものから順に当てる。
 * shown は会話に見つかった文。landed は、それに、読み込んだ会話より前に載ったとみなす文を足したもの。byUnit は、見つかった発言の単位の鍵から、当てた文を引く表。hasOlder は、まだ読み込んでいない前の会話があるか
 */
export function matchDelivered<T extends SentInput>(units: readonly DisplayUnit[], inputs: readonly T[], hasOlder: boolean): { shown: ReadonlySet<T>; landed: ReadonlySet<T>; byUnit: ReadonlyMap<string, T> } {
  // 人の文は人の印の発言に、エージェントの文はエージェントの印の発言にだけ当てる
  const lines = units.flatMap((unit) => {
    if (unit.kind === "secrets_notice") return [{ key: unit.key, ...sentOf(unit.text), at: unit.at, agent: true }];
    return unit.kind === "human" && (unit.fromScreen || unit.agent !== undefined) ? [{ key: unit.key, ...sentOf(unit.text), at: unit.at, agent: unit.agent !== undefined }] : [];
  });
  const since = loadedSince(units, hasOlder);
  // 載ったとみなすのは、渡したとした文だけ。受け取っただけの文は、まだ載っていないことがある
  const isBefore = (input: T): boolean => input.state === "delivered" && since !== null && Date.parse(input.created_at) < since;
  const handed = inputs.filter((input) => isMessage(input) && HANDED.has(input.state));
  const before = handed.filter(isBefore);
  const byUnit = new Map<string, T>();
  // 読み込んだ会話より前に送った文は後に回す。前に載った文が、後で送った同じ文の行を取らないようにする
  for (const input of [...handed.filter((input) => !isBefore(input)), ...before]) {
    const at = lines.findIndex(
      (line) =>
        line.agent === (input.origin !== undefined) &&
        line.text === matchKey(textOf(input)) &&
        line.images === (input.images?.length ?? 0) &&
        (line.at === null || Date.parse(line.at) >= Date.parse(input.created_at) - CLOCK_SKEW_MS),
    );
    if (at === -1) continue;
    const [line] = lines.splice(at, 1);
    byUnit.set(line!.key, input);
  }
  const shown = new Set(byUnit.values());
  return { shown, landed: new Set([...shown, ...before]), byUnit };
}

/** この会話で人が送った文を、古い順に並べる。続けて同じ文は 1 つにまとめる。画像だけの文は、呼び戻す文が無いので除く。nd-factory の仕組み（エージェント）が組んだ文は人が送った文でないので入れない */
export function sentTexts(units: readonly DisplayUnit[], inputs: readonly SentInput[], hasOlder: boolean): readonly string[] {
  const sent: { text: string; at: number }[] = [];
  const { shown, byUnit } = matchDelivered(units, inputs, hasOlder);
  let at = 0;
  for (const unit of units) {
    if (unit.kind !== "human" || unit.agent !== undefined || unit.text.startsWith(INTERRUPTED)) continue;
    const typed = byUnit.get(unit.key);
    const text = typed !== undefined ? textOf(typed) : unit.fromScreen ? splitImageLines(unit.text).text : unit.text;
    if (text.trim() === "") continue;
    // 時刻の無い行は、前の行と同じ時刻とみなして並びを保つ
    at = unit.at === null ? at : Date.parse(unit.at);
    sent.push({ text, at });
  }
  for (const input of inputs) {
    // 渡した文は会話ログにも出るので、読み込んだ会話にあれば足さない
    if (!isMessage(input) || input.origin !== undefined || shown.has(input) || input.answers.length === 0) continue;
    sent.push({ text: textOf(input), at: Date.parse(input.created_at) });
  }
  return sent
    .sort((a, b) => a.at - b.at)
    .map(({ text }) => text)
    .filter((text, i, all) => text !== all[i - 1]);
}

/** たどっている途中の履歴。texts は古い順で、最後は書きかけの文。元の文の写しなので、直しても元の文は変わらない */
export type Recall = { texts: readonly string[]; at: number };

export const startRecall = (sent: readonly string[], draft: string): Recall => ({ texts: [...sent, draft], at: sent.length });

/** 履歴をたどる前の、書きかけの文 */
export const draftOf = (recall: Recall | null): string => recall?.texts.at(-1) ?? "";

/** 1 つ前（-1）か 1 つ新しい文（1）へ移る。欄の今の文は、その場所に残す。移る先が無ければ null */
export function moveRecall({ texts, at }: Recall, current: string, by: -1 | 1): Recall | null {
  const next = at + by;
  if (next < 0 || next >= texts.length) return null;
  return { texts: texts.map((text, i) => (i === at ? current : text)), at: next };
}
