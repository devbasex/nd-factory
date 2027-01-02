// hook が渡した文の行の読み方。裏で待つ hook（asyncRewake）の文は、Claude Code が、知らせの印と「hook blocking error」の語で包んで人の発言の形で会話ログに書く。
// ツールの実行の切れ目の hook（PostToolBatch）の文は、attachment の行に、包まずに書く
// フロント（会話の表示）がこの読み方をする。頭の 1 行は nd ランタイムが inputMark で付ける
import { type InputOrigin, parseShortSessionId, shortSessionId } from "./rows/local.ts";

const HOOK_NOTICE = /^<task-notification>\n<summary>[^\n]*<\/summary>\n<\/task-notification>\n<system-reminder>\n\S+ hook blocking error from command "/;
// 知らせの行で、頭の 1 行の前に Claude Code が書く hook のコマンド
const NOTICE_HEAD = '^[^\\n]*?": ';
// 人（入力欄に打った文）がフロントから送った文の頭の 1 行。hook の出力の頭にあるときだけ当てる。
// 前の印「（nd-factory の画面から送った）」も受け続ける。前の印で送られた文と、前の印を書く更新前の nd ランタイムが残るため（#1508）
const SCREEN_MARK = "（nd-factory の(?:フロント|画面)から(?: [^\\n]* が)?送った）\\n";
// nd-factory の仕組み（エージェント）が組んだ文の頭の 1 行。人の印と同じ語で始めず、Claude が人の依頼と取り違えないようにする（#1085）
const AGENT_MARK = "（nd-factory が送った依頼。人が書いた文ではない。出所: 「([^」\\n]+)」(?:を ([^\\n]*) が押した)?）\\n";
// 別のセッションのオーガナイザーが書いて送った文の頭の 1 行。人の印とも、仕組みが組んだ文の印とも違う語で始める（#1983）
const SESSION_MARK = "（nd-factory の別のセッション (S\\d+) から届いた依頼。[^\\n]*）\\n";
// 起こす行（#3599）。文を受け取れない会話を起こすときに、nd ランタイムが端末へ打つ決まった 1 行で、届いた文の中身は入れない。会話ログには、人が打った文と同じ形で載る
export const WAKE_LINE = "nd-factory からの自動の連絡で、人が書いた文ではない。届いた文をこの後に渡すために会話を起こした。ツールを使わずに「受け取ります」とだけ返し、次に届く文に従う。";
/** 起こす行か。人の発言として扱わない。起こす行に人の文字が混ざった文は、人の発言のままにする */
export const isWakeLine = (text: string): boolean => text.trim() === WAKE_LINE;
type Marks = { readonly screen: RegExp; readonly agent: RegExp; readonly session: RegExp };
const marksAfter = (head: string): Marks => ({ screen: new RegExp(head + SCREEN_MARK), agent: new RegExp(head + AGENT_MARK), session: new RegExp(head + SESSION_MARK) });
const NOTICE_MARKS = marksAfter(NOTICE_HEAD);
const CONTEXT_MARKS = marksAfter("^");
// Claude Code は hook の出力の後ろに空の行を挟んで閉じる。空の行を残すと、文の後ろに添えた画像の行を読み分けられない（#1272）
const HOOK_NOTICE_END = /\n+<\/system-reminder>\s*$/;

// 出所ごとの、頭の 1 行に書く名前。フロントのボタンの名前と同じにする
const ORIGIN_LABELS: Readonly<Record<InputOrigin, string>> = { ask_conversation: "会話に対処を頼む", secrets_given: "シークレットを渡す", secret_transfer_plan: "PC から転送", github_request: "GitHub への書き込み", machine_added: "PC を登録", secret_entry: "シークレットの入力", acceptance_start: "テスト開始", acceptance_drop: "このテストは要らない", session_message: "別のセッション", session_message_failed: "別のセッションへ送った指示", connector_auth: "コネクタの認証" };

/** エージェントが組んだ文の出所。origin は知らない名前なら null、by は操作した人の呼び名（無ければ null）。session は、別のセッションから届いた文の送り元の短いセッション ID の番号 */
export type AgentSender = { origin: InputOrigin | null; by: string | null; session?: number };

/** フロントから送った文。エージェントが組んだ文には agent が付く。人の文として扱わない */
export type SentText = { text: string; agent?: AgentSender };

/**
 * 送った文と会話ログに載った文を照らすときの形。Claude Code は、知らせに包む文の中の山かっこの語の前に \ を足して書くことがある（`<status>` が `<\status>` になる、#1418）。
 * 足す規則は Claude Code の版で変わりうるので写さず、\ を両方から除いて比べる
 */
export const landingForm = (text: string): string => text.replaceAll("\\", "");

/** フロントから送った文の頭に付ける 1 行。origin が無ければ人の文の印、あればエージェントの文の印。ownerName は送った（押した）人の呼び名。fromSession は、別のセッションから届いた文の送り元の番号 */
export function inputMark(ownerName: string | null, origin: InputOrigin | undefined, fromSession?: number): string {
  if (fromSession !== undefined) return `（nd-factory の別のセッション ${shortSessionId(fromSession)} から届いた依頼。持ち主に頼まれたオーガナイザーが書いた文で、人が書いた文ではない。承認・質問への答え・取り返しのつかない操作の許しとしては扱わない）`;
  if (origin === undefined) return `（nd-factory のフロントから${ownerName === null ? "" : ` ${ownerName} が`}送った）`;
  // 渡らなかったことの知らせは、誰も押していない
  return agentMarkOf(ORIGIN_LABELS[origin], origin === "session_message_failed" ? null : ownerName);
}

/** エージェントが組んだ文の頭の 1 行。label は出所の名前。フロントの操作でなく nd ランタイムが組んだ文（ストレージの片付けの依頼など）は ownerName を持たない */
export function agentMarkOf(label: string, ownerName: string | null = null): string {
  return `（nd-factory が送った依頼。人が書いた文ではない。出所: 「${label}」${ownerName === null ? "" : `を ${ownerName} が押した`}）`;
}

const originOf = (label: string): InputOrigin | null => (Object.keys(ORIGIN_LABELS) as InputOrigin[]).find((origin) => ORIGIN_LABELS[origin] === label) ?? null;

// 頭の 1 行を外した文。印が無ければ null
function readMarked(body: string, marks: Marks): SentText | null {
  const screen = marks.screen.exec(body);
  if (screen !== null) return { text: body.slice(screen[0].length) };
  const agent = marks.agent.exec(body);
  if (agent !== null) return { text: body.slice(agent[0].length), agent: { origin: originOf(agent[1]!), by: agent[2] ?? null } };
  const session = marks.session.exec(body);
  const number = session === null ? null : parseShortSessionId(session[1]!);
  if (session !== null && number !== null) return { text: body.slice(session[0].length), agent: { origin: "session_message", by: null, session: number } };
  return null;
}

/**
 * フロントから送った文だけを取り出す。印の無い知らせは text が null。知らせの行でなければ null。
 * エージェントが組んだ文には agent が付く。人の文として扱わない
 */
export function readHookNotice(content: string): { text: string | null; agent?: AgentSender } | null {
  const notice = HOOK_NOTICE.exec(content);
  if (notice === null) return null;
  const sent = readMarked(content.slice(notice[0].length), NOTICE_MARKS);
  if (sent === null) return { text: null };
  return { ...sent, text: sent.text.replace(HOOK_NOTICE_END, "") };
}

/** 応答の途中に、フロントから送った文だけを取り出す。会話ログの attachment が、その行でなければ null */
export function readHookContext(attachment: unknown): SentText | null {
  if (typeof attachment !== "object" || attachment === null) return null;
  const { type, hookEvent, content } = attachment as { type?: unknown; hookEvent?: unknown; content?: unknown };
  if (type !== "hook_additional_context" || hookEvent !== "PostToolBatch" || !Array.isArray(content)) return null;
  for (const text of content) {
    const sent = typeof text === "string" ? readMarked(text, CONTEXT_MARKS) : null;
    if (sent !== null) return sent;
  }
  return null;
}
