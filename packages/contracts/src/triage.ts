import type { ApprovalGate, ApprovalIssuer } from "./rows/decisions.ts";
import { INPUT_ANSWER_MAX, type InputOrigin } from "./rows/local.ts";
import type { MalformedAsk } from "./rows/local/malformed-asks.ts";
import { RELAY_WRITING_RULES } from "./relay-rules.ts";

// オーガナイザーが先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」「バトラーに替える」、#1385・#1445）。
// ワーカーとレフェリーの依頼を、同じセッションのバトラー（いなければオーガナイザー）の会話へ捌くよう頼む文。文は依頼 1 つに 1 回だけ送り、
// 同じ依頼への頼みかは、文が同じかで見分ける（キューの失敗を会話へ自動で頼むのと同じ）。
// バトラーが捌いた結果は、オーガナイザーの会話へ 1 つの文（triageReportText）で知らせる

/** 捌く者のコマンド。`nd-approvals` に足した 4 つ。escalate-failure はキューの失敗を人へ回す（#1507） */
export const TRIAGE_COMMANDS = ["answer", "escalate", "withdraw", "escalate-failure"] as const;
export type TriageCommand = (typeof TRIAGE_COMMANDS)[number];

const ISSUER_NAMES: Readonly<Record<ApprovalIssuer, string>> = { worker: "ワーカー（ndf run）", referee: "レフェリー（ndf supervisor）", organizer: "オーガナイザー", butler: "バトラー" };

/** 依頼を捌く者。バトラーがいればバトラー、いなければオーガナイザー */
export type Triager = "butler" | "organizer";

/** 頼む文に書く、依頼の中身 */
export type TriageAsk = {
  readonly issuer: ApprovalIssuer;
  readonly gate: ApprovalGate;
  readonly title: string;
  readonly repository: string;
  readonly issue: string | null;
  // 依頼を指す値。`nd-approvals` の行の digest と同じ
  readonly digest: string;
  // 頼む先
  readonly triager: Triager;
  readonly until: string;
  // オーガナイザーが代わりに答えてよいか（organizerMayAnswer）
  readonly answerable: boolean;
  // 取り下げられるか（`ndf ask` の質問と検証依頼だけ）
  readonly withdrawable: boolean;
  // 同じ問いへ前の答えを送り直した後に、また来た依頼か
  readonly repeated?: boolean;
};

/** 同じ問いが繰り返されたときに、頼む文へ添える経緯 */
export const TRIAGE_REPEATED_NOTE = "経緯: 24 時間以内に答えた同じ問いへ、前の答えを 1 回送り直しましたが、また同じ問いが出ました。前の答えでは進まない理由を確かめてから捌いてください。";

/** 頼む文の中で、頼む先の名前（ISSUER_NAMES）の直後に続く語。頼む先を文から見分けるのに使う */
const TRIAGER_MARK = "の権限で済むものは";

/** 頼む先の会話へ送る、依頼を捌くよう頼む文 */
export function triageAskText(ask: TriageAsk): string {
  const where = ask.issue ?? ask.repository;
  const name = ISSUER_NAMES[ask.triager];
  const choices = [
    ask.answerable ? `- 自分で回答する: nd-approvals answer ${ask.digest} --word <回答の語> [--text <文>]` : `- この依頼は、要求の承認・リリースの承認・取り返しのつかない操作などで、${name}は回答できません`,
    `- 人へ出す: nd-approvals escalate ${ask.digest} --file <取り次ぎの資料の JSON>（利用者の言語で、前提・課題・決めたいこと・承認の対象・決めること・推す選択肢と理由・要点・選択肢 2〜4 個・読む資料を付ける）`,
    ...(ask.withdrawable ? [`- 取り下げる: nd-approvals withdraw ${ask.digest} --reason <文>`] : []),
  ];
  return [
    `${ISSUER_NAMES[ask.issuer]}が人への問いを出しました。フロントにはまだ出していません。`,
    `内容: ${ask.title}（${where}・区分 ${ask.gate}）`,
    `期限: ${ask.until}（過ぎると元の形のまま人へ出ます）`,
    ...(ask.repeated === true ? [TRIAGE_REPEATED_NOTE] : []),
    `${name}${TRIAGER_MARK}人に問わずに捌き、人の判断が必要なものだけを、判断に必要な材料を付けて人へ出してください。`,
    ...choices,
    ...RELAY_WRITING_RULES,
  ].join("\n");
}

/** バトラーが捌いた結果。answered は自分で答えた・escalated は人へ出した・withdrawn は取り下げた・timed_out は期限までに捌かず人へ出た・disconnected は PC の接続が長く切れていて捌けず人へ出た */
export type TriageOutcome = "answered" | "escalated" | "withdrawn" | "timed_out" | "disconnected";

/** オーガナイザーへ知らせる、捌いた依頼 1 件 */
export type TriageReport = {
  readonly outcome: TriageOutcome;
  readonly title: string;
  readonly repository: string;
  readonly issue: string | null;
  // 答えの文・取り次ぎの資料の題・取り下げの理由の要約。無ければ null
  readonly reason: string | null;
};

const OUTCOME_NAMES: Readonly<Record<TriageOutcome, string>> = { answered: "自分で回答した", escalated: "人へ出した", withdrawn: "取り下げた", timed_out: "期限までに捌かず人へ出た", disconnected: "PC の接続が切れていて捌けず人へ出た" };
// 1 行に書く題と理由の長さの上限（字）。返し 10 件の行が会話への文 1 つ（INPUT_ANSWER_MAX）に収まる長さにする
export const TRIAGE_REPORT_PART_MAX = 150;

// 仕組みが組んだ、返事の要らない知らせの 1 行目に書く語。API・nd ランタイム・フロントは、この語で知らせを見分ける
const NO_REPLY = "知らせだけで、返事は要りません";

/** 仕組みが組んだ、返事の要らない知らせか。文は 1 行目だけを見る。人の文と、別のセッションから届いた文は、同じ語があっても当てない */
export const isNoReplyNotice = ({ origin, answers }: { readonly origin?: InputOrigin | undefined; readonly answers: readonly string[] }): boolean =>
  origin !== undefined && origin !== "session_message" && (answers[0] ?? "").split("\n", 1)[0]!.includes(NO_REPLY);

const shortened = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length <= TRIAGE_REPORT_PART_MAX ? line : `${chars.slice(0, TRIAGE_REPORT_PART_MAX - 1).join("")}…`;
};

// 収まらない行の代わりに書く件数の行
const restLine = (n: number): string => `- ほか ${String(n)} 件`;
const REST_LINE = /^- ほか (\d+) 件$/;

/**
 * バトラーが捌いた結果を、オーガナイザーの会話へ知らせる 1 つの文。依頼 1 件に 1 行を書く。知らせるものが無ければ null。
 * waiting は、まだ渡っていない前の知らせの文（古い順）で、その行を先に並べて 1 つにまとめる。
 * 会話への文 1 つの長さ（INPUT_ANSWER_MAX）に収まらない行は、件数だけを書く
 */
export function triageReportText(reports: readonly TriageReport[], waiting: readonly string[] = []): string | null {
  if (reports.length === 0) return null;
  const head = `バトラーが、人への問いを次のとおり捌きました（${NO_REPLY}）。`;
  const waitingLines = waiting.flatMap((text) => text.split("\n").slice(1));
  // 前の知らせで件数だけになった分
  const omitted = waitingLines.reduce((sum, line) => sum + Number(REST_LINE.exec(line)?.[1] ?? 0), 0);
  const reportLines = reports.map((r) => {
    const reason = r.reason === null || r.reason.trim() === "" ? "" : `・${shortened(r.reason)}`;
    return `- ${r.issue ?? r.repository}・${OUTCOME_NAMES[r.outcome]}・${shortened(r.title)}${reason}`;
  });
  const lines = [...waitingLines.filter((line) => !REST_LINE.test(line)), ...reportLines];
  const kept: string[] = [];
  let length = [...head].length;
  for (const [i, line] of lines.entries()) {
    const left = lines.length - i - 1 + omitted;
    const tail = left === 0 ? 0 : [...restLine(left)].length + 1;
    if (length + 1 + [...line].length + tail > INPUT_ANSWER_MAX) return [head, ...kept, restLine(left + 1)].join("\n");
    kept.push(line);
    length += 1 + [...line].length;
  }
  return [head, ...kept, ...(omitted === 0 ? [] : [restLine(omitted)])].join("\n");
}

/** 頼む文（triageAskText）から、依頼の digest を取る。頼む文でなければ null。どの頼む文も、人へ出すコマンドの行を持つ */
export function triageAskDigest(text: string): string | null {
  return /nd-approvals escalate ([0-9a-f]{64}) --file /.exec(text)?.[1] ?? null;
}

/** 頼む文（triageAskText）の頼む先。頼む文でないか、頼む先が分からなければ null */
export function triageAskTriager(text: string): Triager | null {
  if (triageAskDigest(text) === null) return null;
  return (["butler", "organizer"] as const).find((triager) => text.includes(`${ISSUER_NAMES[triager]}${TRIAGER_MARK}`)) ?? null;
}

/**
 * 形に合わず、依頼にできない質問を、出し直すようオーガナイザーの会話へ頼む 1 つの文（#3490）。ID と合わない項目の名前だけを書き、質問の本文は書かない。
 * 会話への文 1 つの長さ（INPUT_ANSWER_MAX）に収まる分だけを先頭から書き、書いた件数を told に返す。残りは次の文で頼む
 */
export function malformedAsksText(asks: readonly Pick<MalformedAsk, "question_id" | "kind" | "fields">[]): { readonly text: string; readonly told: number } {
  const lines = [
    "次の質問は形が合わないので、フロントに出せません。`ndf ask retract <ID> --reason=<文>` で取り下げ、合わない項目を直して出し直してください。",
    "合わない項目に version があれば、nd ランタイムが NDF より古いことがあります。出し直さず、nd ランタイムの更新を利用者に頼んでください。",
  ];
  const head = lines.length;
  let length = lines.join("\n").length;
  for (const { question_id, kind, fields } of asks) {
    const line = `- ${kind === "verify" ? "検証依頼" : "質問"} ${question_id ?? "（ID も合わない）"}・合わない項目: ${fields.join(", ")}`;
    if (length + 1 + line.length > INPUT_ANSWER_MAX) break;
    lines.push(line);
    length += 1 + line.length;
  }
  return { text: lines.join("\n"), told: lines.length - head };
}
