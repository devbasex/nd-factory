// hook が渡した文の行の読み方。裏で待つ hook（asyncRewake）の文は、Claude Code が、知らせの印と「hook blocking error」の語で包んで人の発言の形で会話ログに書く。
// ツールの実行の切れ目の hook（PostToolBatch）の文は、attachment の行に、包まずに書く
// 画面（会話の表示）と nd ランタイム（今の状況のタイトルの材料）が同じ読み方をする

const HOOK_NOTICE = /^<task-notification>\n<summary>[^\n]*<\/summary>\n<\/task-notification>\n<system-reminder>\n\S+ hook blocking error from command "/;
// 画面から送った文の頭の 1 行。nd ランタイムが付ける（apps/nd-runtime/src/run.ts の placeInputs）。hook の出力の頭にあるときだけ当てる
const SCREEN_MARK = "（nd-factory の画面から(?: [^\\n]* が)?送った）\\n";
const NOTICE_MARK = new RegExp(`^[^\\n]*?": ${SCREEN_MARK}`);
const CONTEXT_MARK = new RegExp(`^${SCREEN_MARK}`);
const HOOK_NOTICE_END = /\n<\/system-reminder>\s*$/;

/** 画面から送った文だけを取り出す。印の無い知らせは text が null。知らせの行でなければ null */
export function readHookNotice(content: string): { text: string | null } | null {
  const notice = HOOK_NOTICE.exec(content);
  if (notice === null) return null;
  const body = content.slice(notice[0].length);
  const mark = NOTICE_MARK.exec(body);
  return { text: mark === null ? null : body.slice(mark[0].length).replace(HOOK_NOTICE_END, "") };
}

/** 応答の途中に、画面から送った文だけを取り出す。会話ログの attachment が、その行でなければ null */
export function readHookContext(attachment: unknown): string | null {
  if (typeof attachment !== "object" || attachment === null) return null;
  const { type, hookEvent, content } = attachment as { type?: unknown; hookEvent?: unknown; content?: unknown };
  if (type !== "hook_additional_context" || hookEvent !== "PostToolBatch" || !Array.isArray(content)) return null;
  const sent = content.find((text: unknown): text is string => typeof text === "string" && CONTEXT_MARK.test(text));
  return sent?.replace(CONTEXT_MARK, "") ?? null;
}
