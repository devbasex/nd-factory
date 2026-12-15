import type { DestinationRow, NoticeRow } from "@nd-factory/contracts/rows/notices";

// 通知の文（docs/nd-factory/detail/decisions.md の「通知先」）。1 行目は種類と課題の番号で、どの通知先でも同じにする。
// 2 行目のプロジェクトの名前と課題の題は、詳しい内容を出す通知先だけに付ける

export type Language = "ja" | "en";

export type Message = {
  readonly kind: NoticeRow["kind"] | "test";
  readonly url: string;
  readonly tag: string;
  // 知らせる課題の番号。前の版の書き手が作った通知と試しは持たない
  readonly issues?: readonly number[] | undefined;
  readonly details?: { readonly project: string | undefined; readonly title: string | undefined };
};

const ISSUES: Record<Language, (first: number, others: number) => string> = {
  ja: (first, others) => `（#${first}${others === 0 ? "" : ` ほか ${others} 件`}）`,
  en: (first, others) => ` (#${first}${others === 0 ? "" : ` and ${others} more`})`,
};

// sprint_ の 2 つは、廃止したスプリントの通知（#632）。廃止の前にできて、まだ送っていない通知だけが使う
const TEXT: Record<Language, Record<Message["kind"], (issues: string) => string>> = {
  ja: {
    approval: (issues) => `承認を待っています${issues}。回答するまで進みません`,
    question: () => "質問が回答を待っています。回答するまで会話は進みません",
    sprint_finished: (issues) => `スプリントが終わりました${issues}`,
    sprint_stopped: (issues) => `Issue が停止しました${issues}。続きから再開するには確認が必要です`,
    cap_reached: () => "月の上限額に達しました",
    test: () => "通知のテストです",
  },
  en: {
    approval: (issues) => `Waiting for your approval${issues}. Nothing moves until you answer`,
    question: () => "A question is waiting for your reply. The conversation waits until you answer",
    sprint_finished: (issues) => `The sprint has finished${issues}`,
    sprint_stopped: (issues) => `Work has stopped${issues}. Check it before you resume`,
    cap_reached: () => "The monthly spend cap has been reached",
    test: () => "This is a test notification",
  },
};

// Web Push の本文は、暗号化した後で 4,096 バイトまでしか運べない。ロック画面に出る長さとしてもこれで足りる
const PROJECT_MAX = 40;
const TITLE_MAX = 80;

// 改行と、見えない文字・文の向きを変える文字を空白にし、長ければ切り詰める
function oneLine(text: string, max: number): string {
  const chars = [...text.replace(/[\p{C}\p{Z}]+/gu, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

const WIDE: Readonly<Record<string, string>> = { "&": "&amp;", "<": "＜", ">": "＞", "*": "＊", _: "＿", "~": "～", "`": "｀", "@": "＠" };

/** Slack が書式・メンション・リンクとして読まない文にする。記号は幅の広い字に替え、URL とドメインの名前は見えない字で切る */
export const slackPlain = (text: string): string => text.replace(/[&<>*_~`@]/g, (c) => WIDE[c] ?? c).replace(/[.:]/g, "$&\u2060");

export function messageText(message: Message, language: Language, to: Pick<DestinationRow, "show_details">, plain: (text: string) => string): string {
  const [first, ...others] = message.issues ?? [];
  const line = TEXT[language][message.kind](first === undefined ? "" : ISSUES[language](first, others.length));
  if (to.show_details !== true) return line;
  const { project = "", title = "" } = message.details ?? {};
  const details = [oneLine(project, PROJECT_MAX), oneLine(title, TITLE_MAX)].filter((part) => part !== "").map(plain);
  return details.length === 0 ? line : `${line}\n${details.join(" / ")}`;
}
