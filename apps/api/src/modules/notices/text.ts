import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { NOTICE_BODY_MAX, NOTICE_NAME_MAX, NOTICE_TITLE_MAX, noticeLine } from "@nd-factory/contracts/notice-text";
import { APPROVAL_CATEGORIES, type ApprovalGate } from "@nd-factory/contracts/rows/decisions";
import { storageNoticeText } from "@nd-factory/contracts/storage-alerts";
import type { MfaChange, MfaMethodKind } from "@nd-factory/contracts/rows/mfa";
import type { FrontNoticeKind } from "@nd-factory/contracts/rows/local/front-watches";
import type { DestinationRow, FrontNoticeFacts, NoticeRow, StorageNoticeFacts } from "@nd-factory/contracts/rows/notices";

// 通知の文（docs/nd-factory/detail/decisions.md の「通知先」）。題は「種類 → 決めること」、本文は「プロジェクトの名前 → すること・止まること → 変わること → Issue の番号と題」の順で、
// 上限を超えた分は後ろから切る。Web Push と Slack が同じ文を使う

export type Language = "ja" | "en";

// digest は、まとめて受け取る通知先へ決めた時刻に送る 1 通で、待っている通知の件数だけを持つ
export type Message = {
  readonly kind: NoticeRow["kind"] | "test" | "digest";
  readonly url: string;
  readonly tag: string;
  // 知らせる課題の番号。試しは持たない
  readonly issues?: readonly number[] | undefined;
  // 承認の通知の、何を承認するか
  readonly approval?: NoticeRow["approval"];
  // リポジトリの登録を頼む通知か（登録するまで承認できない）
  readonly hold?: boolean;
  // 承認を取り直す依頼か。通知の頭に印を付ける。印は中身を伝えないので、題を載せない依頼でも持つ（#3721）
  readonly reasked?: boolean;
  // どの通知先にも中身を載せない依頼か（仕事のリポジトリの依頼と、持ち主だけが読める依頼）。種類ごとの決まった題にする
  readonly hidden?: boolean;
  // title は Issue の題、subject は何を決めるか（1 文の要約。無ければ依頼の題）。subject は、Web Push ではどの通知先でも題に載せる
  readonly details?: { readonly project: string | undefined; readonly title: string | undefined; readonly subject?: string | undefined } | undefined;
  // 所有PC のストレージの通知の、文の材料（storage だけが持つ）
  readonly storage?: StorageNoticeFacts | undefined;
  // 食い違いの通知の、文の材料（front だけが持つ）
  readonly front?: FrontNoticeFacts | undefined;
  // 多要素認証の変更の通知の、文の材料（mfa だけが持つ）。時刻は利用者の時刻帯で書く
  readonly mfa?: { readonly change: MfaChange; readonly at: string; readonly timeZone: string } | undefined;
  // 認証を待つコネクタの種類の ID（connector_auth だけが持つ）
  readonly connector?: string | undefined;
  // まとめた通知の件数（digest だけが持つ）
  readonly count?: number;
};

/** 通知の題と本文。依頼でも所有PC の知らせでもない通知（試し・まとめた 1 通など）は、題を持たない */
export type NoticeText = { readonly title: string | null; readonly body: string };

// 「種類ごとの決まった題」を 40 文字（半角）に収める、バージョンの長さ
const VERSION_MAX = 15;

type Words = {
  // 題の頭。承認の区分に当たらない依頼（起票の依頼・質問）は承認と呼ばない（docs/nd-factory/detail/decisions.md の「承認の区分」）
  readonly head: { readonly approval: string; readonly question: string; readonly verification: string };
  readonly reasked: string;
  // 中身を載せないときの、題の「決めること」
  readonly decide: Readonly<Record<ApprovalGate, (version: string) => string>>;
  // 題に入れるバージョン。分からなければ「新しいバージョン」
  readonly version: (known: string) => string;
  // 本文の 1 文目。すること（答えること）と、それまで止まること
  readonly until: Readonly<Record<ApprovalGate, string>>;
  // 中身を載せないときの、本文の続き
  readonly open: string;
  readonly hold: NoticeText & { readonly title: string };
  readonly issue: (first: number, title: string, others: number) => string;
  readonly end: string;
  readonly gap: string;
};

const WAITING_JA = "答えるまで、待っている作業は進みません。";
const WAITING_EN = "The waiting work resumes after you answer.";
const WORDS: Readonly<Record<Language, Words>> = {
  ja: {
    head: { approval: "承認", question: "質問", verification: "検証依頼" },
    reasked: "【再承認依頼】",
    decide: {
      requirement: () => "この内容で作るか",
      design: () => "この設計で作るか",
      merge: () => "変更を本番に出すか",
      release: (version) => `${version}を公開するか`,
      release_pull: (version) => `${version}の変更を取り込むか`,
      issue_request: () => "Issue を作るか",
      other: () => "あなたの答えが必要です",
      ask: () => "あなたの答えが必要です",
      verify: () => "確認をお願いします",
    },
    version: (known) => (known === "" ? "新しいバージョン" : `${known} `),
    until: {
      requirement: "承認するまで、作り始めません。",
      design: "承認するまで、作り始めません。",
      merge: "承認するまで、本番に出ません。",
      release: "承認するまで、公開されません。",
      release_pull: "承認するまで、リリースが進みません。",
      issue_request: "答えるまで、Issue は作られません。",
      other: WAITING_JA,
      ask: WAITING_JA,
      verify: "結果を答えるまで、完了になりません。",
    },
    open: "開くと、内容を読んで答えられます。",
    hold: { title: "登録: リポジトリを追加してください", body: "プロジェクトに登録するまで、答えられず進みません。" },
    issue: (first, title, others) => `（#${first}${title === "" ? "" : ` ${title}`}${others === 0 ? "" : ` ほか ${others} 件`}）`,
    end: "。",
    gap: "",
  },
  en: {
    head: { approval: "Approval", question: "Question", verification: "Verification" },
    reasked: "[Re-approval request] ",
    decide: {
      requirement: () => "Build this?",
      design: () => "Build with this design?",
      merge: () => "Ship to production?",
      release: (version) => `Publish ${version}?`,
      release_pull: (version) => `Merge ${version} changes?`,
      issue_request: () => "Create an issue?",
      other: () => "Your answer is needed",
      ask: () => "Your answer is needed",
      verify: () => "Please check this",
    },
    version: (known) => (known === "" ? "new version" : known),
    until: {
      requirement: "Work won't start until you approve.",
      design: "Work won't start until you approve.",
      merge: "Nothing ships until you approve.",
      release: "Nothing is published until you approve.",
      release_pull: "The release waits until you approve.",
      issue_request: "No issue is created until you answer.",
      other: WAITING_EN,
      ask: WAITING_EN,
      verify: "This stays open until you report the result.",
    },
    open: "Open to read the details and answer.",
    hold: { title: "Setup: Add the repository", body: "Add the repository to the project to continue." },
    issue: (first, title, others) => `(#${first}${title === "" ? "" : ` ${title}`}${others === 0 ? "" : ` and ${others} more`})`,
    end: ".",
    gap: " ",
  },
};

// 依頼でない通知の本文。sprint_ の 2 つと cap_reached は、廃止した通知（#632）で、廃止の前にできてまだ送っていない通知だけが使う
type PlainKind = Exclude<Message["kind"], "approval" | "question" | "verification" | "storage" | "front" | "mfa" | "mfa_request" | "connector_auth">;
const PLAIN: Readonly<Record<Language, Readonly<Record<PlainKind, (issue: string, count: number) => string>>>> = {
  ja: {
    sprint_finished: (issue) => `スプリントが終わりました${issue}`,
    sprint_stopped: (issue) => `Issue が停止しました${issue}。続きから再開するには確認が必要です`,
    cap_reached: () => "月の上限額に達しました",
    test: () => "テスト通知です",
    digest: (_issue, count) => `まとめて答えればよいものが ${String(count)} 件あります`,
  },
  en: {
    sprint_finished: (issue) => `The sprint has finished${issue}`,
    sprint_stopped: (issue) => `Work has stopped${issue}. Check it before you resume`,
    cap_reached: () => "The monthly spend cap has been reached",
    test: () => "This is a test notification",
    digest: (_issue, count) => `${String(count)} ${count === 1 ? "item is" : "items are"} waiting for your reply`,
  },
};

// フロントとの食い違いと、つながらない PC の通知の文（docs/nd-factory/detail/decisions.md の「持ち主への知らせ」）。what は何が出ていないか、next は次にすること
type FrontWords = { readonly title: string; readonly next: string; readonly what: string };
const FRONT_OFFLINE: Readonly<Record<Language, FrontWords>> = {
  ja: { title: "PC がつながっていません", next: "PC の電源・ネットワーク・nd ランタイムを確認してください。", what: "つながるまで、このPC のセッションは進みません。" },
  en: { title: "PC is not connected", next: "Check the power, the network, and the nd runtime of the PC. ", what: "Sessions on this PC wait until it reconnects." },
};
const FRONT_OUTDATED: Readonly<Record<Language, FrontWords>> = {
  ja: { title: "nd ランタイムが古くなっています", next: "設定の「所有PC」で nd ランタイムを更新してください。", what: "古いままでは、フロントとの食い違いを自動で直せません。" },
  en: { title: "nd runtime is outdated", next: "Update the nd runtime in \"Your machines\" in settings. ", what: "Until then, mismatches with this site are not fixed automatically. " },
};
const FRONT_MISMATCH: Readonly<Record<Language, Omit<FrontWords, "what"> & { readonly what: Readonly<Record<Exclude<FrontNoticeKind, "offline" | "outdated">, string>> }>> = {
  ja: {
    title: "フロントに正しく出ていません",
    next: "知らせの出ているセッションを開き、何を待っているかを会話で聞いてください。",
    what: {
      request: "回答を待つ依頼が出ていません。",
      talk: "送信したメッセージか回答の結果が出ていません。",
      settled_request: "済んだ依頼が残っています。",
      other: "PC の今の様子が出ていません。",
    },
  },
  en: {
    title: "Not shown correctly",
    next: "Open the session with the notice and ask it what it is waiting for. ",
    what: {
      request: "A request for you is missing. ",
      talk: "The result of a message or answer is missing. ",
      settled_request: "A finished request is still listed. ",
      other: "The latest PC state is missing. ",
    },
  },
};

/** 食い違いの通知の題と本文。本文は、次にすること・何が出ていないかの順で、更新の知らせと重なれば、次にすることは更新だけにする。上限を超えた分は後ろから切る */
function frontText({ machine_name, kinds }: FrontNoticeFacts, language: Language): NoticeText {
  const pc = kinds.includes("offline") ? FRONT_OFFLINE[language] : kinds.includes("outdated") ? FRONT_OUTDATED[language] : null;
  const { title, next } = pc ?? FRONT_MISMATCH[language];
  const missing = [pc?.what ?? "", ...kinds.map((kind) => (kind === "offline" || kind === "outdated" ? "" : FRONT_MISMATCH[language].what[kind]))].join("");
  return { title: noticeLine(`${title}: ${noticeLine(machine_name, NOTICE_NAME_MAX)}`, NOTICE_TITLE_MAX), body: noticeLine(`${next}${missing}`, NOTICE_BODY_MAX) };
}

type MfaWords = {
  readonly title: string;
  readonly kinds: Readonly<Record<MfaMethodKind, string>>;
  readonly method: Readonly<Record<"method_added" | "method_deleted", (kind: string, name: string) => string>>;
  readonly codes: Readonly<Record<"recovery_code_used" | "recovery_codes_created", string>>;
  readonly locked: (until: string | null) => string;
};
const MFA: Readonly<Record<Language, MfaWords>> = {
  ja: {
    title: "多要素認証: 変更がありました",
    kinds: { passkey: "パスキー", totp: "認証アプリ" },
    method: { method_added: (kind, name) => `${kind}「${name}」が登録されました。`, method_deleted: (kind, name) => `${kind}「${name}」が削除されました。` },
    codes: { recovery_code_used: "控えのコードが使われました。", recovery_codes_created: "控えのコードが再作成されました。" },
    locked: (until) => `コードの失敗が続いたため、認証アプリのコードを${until === null ? "、パスキーか控えのコードで確認するまで" : ` ${until} まで`}受け付けません。`,
  },
  en: {
    title: "Multi-factor authentication changed",
    kinds: { passkey: "Passkey", totp: "Authenticator app" },
    method: { method_added: (kind, name) => `${kind} "${name}" was added.`, method_deleted: (kind, name) => `${kind} "${name}" was deleted.` },
    codes: { recovery_code_used: "A recovery code was used.", recovery_codes_created: "Recovery codes were recreated." },
    locked: (until) => `After repeated failures, authenticator app codes are not accepted until ${until ?? "you verify with a passkey or a recovery code"}.`,
  },
};

/** 多要素認証の変更の題と本文。本文は、いつ・何が起きたかの順 */
function mfaText({ change, at, timeZone }: NonNullable<Message["mfa"]>, language: Language): NoticeText {
  const words = MFA[language];
  const format = new Intl.DateTimeFormat(language, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZoneName: "short", timeZone });
  const timeOf = (iso: string): string => format.format(new Date(iso));
  const happened = (): string => {
    switch (change.kind) {
      case "method_added":
      case "method_deleted":
        return words.method[change.kind](words.kinds[change.method.kind], noticeLine(change.method.name));
      case "codes_locked":
        return words.locked(change.locked_until === null ? null : timeOf(change.locked_until));
      default:
        return words.codes[change.kind];
    }
  };
  return { title: noticeLine(words.title, NOTICE_TITLE_MAX), body: noticeLine(`${timeOf(at)}: ${happened()}`, NOTICE_BODY_MAX) };
}

// 確かめの依頼の文。操作・シークレットの名前と値・番号は、どの通知先にも載せない（docs/nd-factory/mfa-phone.md の「知らせる先」）
const MFA_REQUEST: Readonly<Record<Language, NoticeText>> = {
  ja: { title: "PC の操作を確かめてください", body: "開いて、PC に出ている番号を入れてください" },
  en: { title: "Confirm the action on your PC", body: "Open this and enter the number shown on your PC" },
};

// 認証の依頼の文（docs/nd-factory/connector-auth-requests.md の「知らせと片付け」）
const CONNECTOR_AUTH: Readonly<Record<Language, { readonly title: (name: string) => string; readonly unnamed: string; readonly body: string }>> = {
  ja: { title: (name) => `認証: ${name}の認証が必要です`, unnamed: "コネクタ", body: "認証するまで、待っている作業は進みません。" },
  en: { title: (name) => `Authentication: ${name} needs you to sign in`, unnamed: "A connector", body: "The waiting work resumes after you authenticate." },
};

/** 認証の依頼の題と本文。Slack はほかの人も読むことがあるので、詳しい内容を出す通知先にだけ種類の名前を載せる。自分で足したコネクタの名前（つなぐ先のホスト）は、どこにも載せない */
function connectorAuthText({ connector }: Message, language: Language, { kind, show_details }: Pick<DestinationRow, "kind" | "show_details">): NoticeText {
  const { title, unnamed, body } = CONNECTOR_AUTH[language];
  const name = kind === "slack" && show_details !== true ? undefined : CONNECTORS.find(({ id }) => id === connector)?.name[language];
  const shown = name === undefined ? unnamed : language === "ja" ? `${name} ` : name;
  return { title: noticeLine(title(shown), NOTICE_TITLE_MAX), body };
}

const WIDE: Readonly<Record<string, string>> = { "&": "&amp;", "<": "＜", ">": "＞", "*": "＊", _: "＿", "~": "～", "`": "｀", "@": "＠" };

/** Slack が書式・メンション・リンクとして読まない文にする。記号は幅の広い字に替え、URL とドメインの名前は見えない字で切る */
export const slackPlain = (text: string): string => text.replace(/[&<>*_~`@]/g, (c) => WIDE[c] ?? c).replace(/[.:]/g, "$&\u2060");

/** Issue の番号と題。番号が無ければ空 */
function issueText({ issues = [] }: Message, { issue }: Words, title = ""): string {
  const [first, ...others] = issues;
  return first === undefined ? "" : issue(first, title, others.length);
}

/** 題の頭。承認の区分に当たらない依頼は、承認と呼ばない */
function headOf(gate: ApprovalGate, { head, reasked }: Words, isReasked: boolean): string {
  const isApproval = APPROVAL_CATEGORIES[gate] !== null;
  // 印だけで承認の依頼だと分かるので、決めることの長さを空けるために「承認: 」を省く
  if (isApproval && isReasked) return reasked;
  return `${isApproval ? head.approval : gate === "verify" ? head.verification : head.question}: `;
}

/** 依頼の中身を載せる通知先だけの、本文の材料。asked は、題に書いた「決めること」 */
function detailsOf({ details, approval }: Message, asked: string, end: string): { readonly name: string; readonly behavior: string; readonly issueTitle: string } {
  const { project = "", title = "" } = details ?? {};
  const name = noticeLine(project, NOTICE_NAME_MAX);
  const behavior = noticeLine(approval?.behavior ?? "");
  const issueTitle = noticeLine(title);
  return {
    name: name === "" ? "" : `${name}: `,
    behavior: behavior === "" || /[。．.!?！？]$/u.test(behavior) ? behavior : `${behavior}${end}`,
    issueTitle: issueTitle === asked ? "" : issueTitle,
  };
}
const NO_DETAILS = { name: "", behavior: "", issueTitle: "" };

/** 依頼の通知の文。gate は依頼の区分 */
function requestText(message: Message, gate: ApprovalGate, words: Words, { kind, show_details }: Pick<DestinationRow, "kind" | "show_details">): NoticeText {
  const isReasked = message.reasked === true;
  if (message.hold === true) return { title: `${isReasked ? words.reasked : ""}${words.hold.title}`, body: words.hold.body };
  const hidden = message.hidden === true || (kind === "slack" && show_details !== true);
  const asked = hidden ? "" : noticeLine(message.details?.subject ?? "");
  const decide = asked === "" ? words.decide[gate](words.version(noticeLine(message.approval?.version ?? "", VERSION_MAX))) : asked;
  const { name, behavior, issueTitle } = show_details === true && !hidden ? detailsOf(message, asked, words.end) : NO_DETAILS;
  const sentences = [`${name}${words.until[gate]}`, hidden ? words.open : "", behavior, issueText(message, words, issueTitle)];
  return { title: noticeLine(`${headOf(gate, words, isReasked)}${decide}`, NOTICE_TITLE_MAX), body: noticeLine(sentences.filter((part) => part !== "").join(words.gap), NOTICE_BODY_MAX) };
}

/** 通知先 1 つへ送る題と本文 */
export function noticeText(message: Message, language: Language, to: Pick<DestinationRow, "kind" | "show_details">): NoticeText {
  const words = WORDS[language];
  switch (message.kind) {
    case "storage":
      return message.storage === undefined ? { title: null, body: "" } : storageNoticeText(message.storage, language);
    case "front":
      return message.front === undefined ? { title: null, body: "" } : frontText(message.front, language);
    case "mfa":
      return message.mfa === undefined ? { title: null, body: "" } : mfaText(message.mfa, language);
    case "mfa_request":
      return MFA_REQUEST[language];
    case "connector_auth":
      return connectorAuthText(message, language, to);
    case "approval":
      return requestText(message, message.approval?.gate ?? "other", words, to);
    case "question":
      return requestText(message, "ask", words, to);
    case "verification":
      return requestText(message, "verify", words, to);
    default: {
      const issue = issueText(message, words);
      return { title: null, body: PLAIN[language][message.kind](issue === "" ? "" : `${words.gap}${issue}`, message.count ?? 0) };
    }
  }
}
