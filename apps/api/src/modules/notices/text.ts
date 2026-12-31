import { APPROVAL_CATEGORIES } from "@nd-factory/contracts/rows/decisions";
import { storageNoticeText } from "@nd-factory/contracts/storage-alerts";
import type { DestinationRow, NoticeRow, StorageNoticeFacts } from "@nd-factory/contracts/rows/notices";

// 通知の文（docs/nd-factory/detail/decisions.md の「通知先」）。1 行目は、何を決めるか・課題の番号・今できるかで、どの通知先でも同じにする。
// 2 行目のプロジェクトの名前と課題の題と変わる動作の 1 文は、詳しい内容を出す通知先だけに付ける

export type Language = "ja" | "en";

// digest は、まとめて受け取る通知先へ決めた時刻に送る 1 通で、待っている通知の件数だけを持つ
export type Message = {
  readonly kind: NoticeRow["kind"] | "test" | "digest";
  readonly url: string;
  readonly tag: string;
  // 知らせる課題の番号。前の版の書き手が作った通知と試しは持たない
  readonly issues?: readonly number[] | undefined;
  // 承認の通知の、何を承認するかと CI。前の版の書き手が作った通知には無い
  readonly approval?: NoticeRow["approval"];
  // リポジトリの登録を頼む通知か（登録するまで承認できない）。1 行目を、今承認できるという文に替える
  readonly hold?: boolean;
  // 承認を取り直す依頼か。通知の頭に印を付ける。印は中身を伝えないので、題を載せない依頼でも持つ（#3721）
  readonly reasked?: boolean;
  // subject は依頼の題（「承認待ち・問い合わせ」の行の題）。Web Push の通知の題に、どの通知先でも載せる。仕事のリポジトリの依頼では持たない
  readonly details?: { readonly project: string | undefined; readonly title: string | undefined; readonly subject?: string | undefined };
  // 所有PC のストレージの通知の、文の材料（storage だけが持つ）
  readonly storage?: StorageNoticeFacts | undefined;
  // まとめた通知の件数（digest だけが持つ）
  readonly count?: number;
};

type Approval = NonNullable<NoticeRow["approval"]>;

const ISSUES: Record<Language, (first: number, others: number) => string> = {
  ja: (first, others) => `（#${first}${others === 0 ? "" : ` ほか ${others} 件`}）`,
  en: (first, others) => ` (#${first}${others === 0 ? "" : ` and ${others} more`})`,
};

// 何を承認するか。版はリリースの区分だけが使う。ask と verify は質問と検証依頼の通知になるので、ここに来ない。
const GATE: Record<Language, Record<Approval["gate"], (version: string) => string>> = {
  ja: {
    requirement: () => "要求の承認",
    design: () => "設計の承認",
    merge: () => "本番へのマージの承認",
    release: (v) => `${v === "" ? "" : `${v} の`}リリースの確認`,
    release_pull: (v) => `${v === "" ? "" : `${v} の`}リリースの PR のマージの承認`,
    issue_request: () => "起票の依頼",
    other: () => "その他の質問",
    ask: () => "質問",
    verify: () => "検証依頼",
  },
  en: {
    requirement: () => "Requirement approval",
    design: () => "Design approval",
    merge: () => "Approval to merge to production",
    release: (v) => `Approval to release${v === "" ? "" : ` ${v}`}`,
    release_pull: (v) => `Approval to merge the release pull request${v === "" ? "" : ` for ${v}`}`,
    issue_request: () => "Issue request",
    other: () => "Other question",
    ask: () => "Question",
    verify: () => "Verification request",
  },
};

// 今承認できるか。通知は人が今答えられる依頼にだけ作るので、CI が実行中・失敗の文は無い
const CI: Record<Language, Record<Approval["ci"], string>> = {
  ja: { passed: "CI は通過し、今承認できます", none: "CI の対象が無く、今承認できます" },
  en: { passed: "CI passed; you can approve now", none: "No CI to wait for; you can approve now" },
};
// 承認の区分（要求の承認・設計の承認・リリースの承認）に当たらない依頼は、承認と呼ばない（docs/nd-factory/detail/decisions.md の「承認の区分」）
const CI_ANSWER: Record<Language, Record<Approval["ci"], string>> = {
  ja: { passed: "CI は通過し、今回答できます", none: "CI の対象が無く、今回答できます" },
  en: { passed: "CI passed; you can answer now", none: "No CI to wait for; you can answer now" },
};
const ciText = (language: Language, a: Approval): string => (APPROVAL_CATEGORIES[a.gate] === null ? CI_ANSWER : CI)[language][a.ci];

/** 何を承認するか。前の版の書き手が作った通知は null */
const gateText = (language: Language, { gate, version = "" }: Partial<Approval>, plain: (text: string) => string): string | null =>
  gate === undefined ? null : GATE[language][gate](plain(oneLine(version, VERSION_MAX)));

const approvalLine: Record<Language, (issues: string, approval: Approval | undefined, plain: (text: string) => string) => string> = {
  ja: (issues, a, plain) => {
    const name = gateText("ja", a ?? {}, plain);
    return a === undefined || name === null ? `承認の依頼${issues}` : `${name}${issues}。${ciText("ja", a)}`;
  },
  en: (issues, a, plain) => {
    const name = gateText("en", a ?? {}, plain);
    return a === undefined || name === null ? `Approval requested${issues}` : `${name}${issues}. ${ciText("en", a)}`;
  },
};

// 何を承認するかを持たない通知での呼び方
const UNNAMED_APPROVAL: Record<Language, string> = { ja: "承認", en: "An approval" };
/** 登録するまで承認できない依頼の 1 行目 */
const HOLD_LINE: Record<Language, (name: string) => string> = {
  ja: (name) => `${name}が、リポジトリの登録を待っています。プロジェクトに登録すると進みます`,
  en: (name) => `${name} is waiting for its repository to be added to the project. Add the repository to continue`,
};
const holdLine = (language: Language, issues: string, approval: Approval | undefined, plain: (text: string) => string): string => HOLD_LINE[language](`${gateText(language, approval ?? {}, plain) ?? UNNAMED_APPROVAL[language]}${issues}`);

// sprint_ の 2 つは、廃止したスプリントの通知（#632）。廃止の前にできて、まだ送っていない通知だけが使う
const TEXT: Record<Language, Record<Message["kind"], (issues: string, message: Message, plain: (text: string) => string) => string>> = {
  ja: {
    approval: (issues, m, plain) => (m.hold === true ? holdLine("ja", issues, m.approval, plain) : approvalLine.ja(issues, m.approval, plain)),
    question: (issues) => `質問への回答を待っています${issues}`,
    verification: (issues) => `あなたにしかできない確認を頼まれています${issues}。手順を見て結果を回答してください`,
    sprint_finished: (issues) => `スプリントが終わりました${issues}`,
    sprint_stopped: (issues) => `Issue が停止しました${issues}。続きから再開するには確認が必要です`,
    cap_reached: () => "月の上限額に達しました",
    storage: (_issues, m, plain) => (m.storage === undefined ? "" : plain(storageNoticeText(m.storage, "ja").body)),
    test: () => "テスト通知です",
    digest: (_issues, m) => `まとめて答えればよいものが ${String(m.count ?? 0)} 件あります`,
  },
  en: {
    approval: (issues, m, plain) => (m.hold === true ? holdLine("en", issues, m.approval, plain) : approvalLine.en(issues, m.approval, plain)),
    question: (issues) => `A question is waiting for your reply${issues}`,
    verification: (issues) => `You have been asked to check something only you can do${issues}. Follow the steps and report the result`,
    sprint_finished: (issues) => `The sprint has finished${issues}`,
    sprint_stopped: (issues) => `Work has stopped${issues}. Check it before you resume`,
    cap_reached: () => "The monthly spend cap has been reached",
    storage: (_issues, m, plain) => (m.storage === undefined ? "" : plain(storageNoticeText(m.storage, "en").body)),
    test: () => "This is a test notification",
    digest: (_issues, m) => `${String(m.count ?? 0)} ${m.count === 1 ? "item is" : "items are"} waiting for your reply`,
  },
};

// Web Push の本文は、暗号化した後で 4,096 バイトまでしか運べない。ロック画面に出る長さとしてもこれで足りる
const PROJECT_MAX = 40;
const TITLE_MAX = 80;
const BEHAVIOR_MAX = 80;
const VERSION_MAX = 32;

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
  const line = TEXT[language][message.kind](first === undefined ? "" : ISSUES[language](first, others.length), message, plain);
  if (to.show_details !== true) return line;
  const { project = "", title = "" } = message.details ?? {};
  const details = [oneLine(project, PROJECT_MAX), oneLine(title, TITLE_MAX), oneLine(message.approval?.behavior ?? "", BEHAVIOR_MAX)].filter((part) => part !== "").map(plain);
  return details.length === 0 ? line : `${line}\n${details.join(" / ")}`;
}

// Web Push の通知の題の頭。「承認待ち・問い合わせ」に並ぶ依頼の通知だけが持つ。承認の区分に当たらない依頼（起票の依頼・その他の質問）は承認と呼ばない
const SUBJECT_HEAD: Record<Language, { readonly approval: string; readonly question: string; readonly verification: string }> = {
  ja: { approval: "承認", question: "質問", verification: "検証依頼" },
  en: { approval: "Approval", question: "Question", verification: "Verification" },
};

const REASKED_MARK: Record<Language, string> = { ja: "【再承認依頼】", en: "[Re-approval request] " };

/** 承認を取り直す依頼の通知の頭に付ける印。ほかの通知では空 */
export const reaskedMark = (message: Message, language: Language): string => (message.reasked === true ? REASKED_MARK[language] : "");

/**
 * Web Push の通知の題。依頼の通知は「承認: 依頼の題」の形にする。依頼の題を持たない通知（仕事のリポジトリの依頼など）は、何を承認するかを載せる。
 * ストレージの通知の題は PC の名前で、Slack にも付ける。依頼でない通知（試し・まとめた 1 通）はサービスの名前にする
 */
export function pushTitle(message: Message, language: Language): string {
  const { kind, approval } = message;
  if (message.storage !== undefined) return storageNoticeText(message.storage, language).title;
  if (kind !== "approval" && kind !== "question" && kind !== "verification") return "nd-factory";
  const heads = SUBJECT_HEAD[language];
  const head = kind === "approval" && approval !== undefined && APPROVAL_CATEGORIES[approval.gate] === null ? heads.question : heads[kind];
  const subject = oneLine(message.details?.subject ?? "", TITLE_MAX);
  const fallback = gateText(language, approval ?? {}, (text) => text) ?? "nd-factory";
  return `${reaskedMark(message, language)}${head}: ${subject === "" ? fallback : subject}`;
}
