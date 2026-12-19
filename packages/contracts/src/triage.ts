import type { ApprovalGate, ApprovalIssuer } from "./rows/decisions.ts";

// オーガナイザーが先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」、#1385）。
// ワーカーとレフェリーの依頼を、同じセッションのオーガナイザーの会話へ捌くよう頼む文。文は依頼 1 つに 1 回だけ送り、
// 同じ依頼への頼みかは、文が同じかで見分ける（キューの失敗を会話へ自動で頼むのと同じ）

/** オーガナイザーのコマンド。`nd-approvals` に足した 3 つ */
export const TRIAGE_COMMANDS = ["answer", "escalate", "withdraw"] as const;
export type TriageCommand = (typeof TRIAGE_COMMANDS)[number];

const ISSUER_NAMES: Readonly<Record<ApprovalIssuer, string>> = { worker: "ワーカー（ndf run）", referee: "レフェリー（ndf supervisor）", organizer: "オーガナイザー" };

/** 頼む文に書く、依頼の中身 */
export type TriageAsk = {
  readonly issuer: ApprovalIssuer;
  readonly gate: ApprovalGate;
  readonly title: string;
  readonly repository: string;
  readonly issue: string | null;
  // 依頼を指す値。`nd-approvals` の行の digest と同じ
  readonly digest: string;
  readonly until: string;
  // オーガナイザーが代わりに答えてよいか（organizerMayAnswer）
  readonly answerable: boolean;
  // 取り下げられるか（`ndf ask` の質問と検証依頼だけ）
  readonly withdrawable: boolean;
};

/** オーガナイザーの会話へ送る、依頼を捌くよう頼む文 */
export function triageAskText(ask: TriageAsk): string {
  const where = ask.issue ?? ask.repository;
  const choices = [
    ask.answerable ? `- 自分で回答する: nd-approvals answer ${ask.digest} --word <回答の語> [--text <文>]` : "- この依頼は、設計の承認・リリースの承認・取り返しのつかない操作などで、オーガナイザーは回答できません",
    `- 人へ出す: nd-approvals escalate ${ask.digest} --file <取り次ぎの資料の JSON>（利用者の言語で、選択肢 2〜4 個・推す選択肢と理由・材料を付ける）`,
    ...(ask.withdrawable ? [`- 取り下げる: nd-approvals withdraw ${ask.digest} --reason <文>`] : []),
  ];
  return [
    `${ISSUER_NAMES[ask.issuer]}が人への問いを出しました。画面にはまだ出していません。`,
    `内容: ${ask.title}（${where}・区分 ${ask.gate}）`,
    `期限: ${ask.until}（過ぎると元の形のまま人へ出ます）`,
    "オーガナイザーの権限で済むものは人に問わずに捌き、人の判断が必要なものだけを、判断に必要な材料を付けて人へ出してください。",
    ...choices,
  ].join("\n");
}

/** 頼む文（triageAskText）から、依頼の digest を取る。頼む文でなければ null。どの頼む文も、人へ出すコマンドの行を持つ */
export function triageAskDigest(text: string): string | null {
  return /nd-approvals escalate ([0-9a-f]{64}) --file /.exec(text)?.[1] ?? null;
}
