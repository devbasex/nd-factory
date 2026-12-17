// 裏で待つ hook（asyncRewake）が渡した文の行の読み方。Claude Code が、知らせの印と「hook blocking error」の語で包んで人の発言の形で会話ログに書く。
// 画面（会話の表示）と nd ランタイム（今の状況のタイトルの材料）が同じ読み方をする

const HOOK_NOTICE = /^<task-notification>\n<summary>[^\n]*<\/summary>\n<\/task-notification>\n<system-reminder>\n\S+ hook blocking error from command "/;
// 画面から送った文の頭の 1 行。nd ランタイムが付ける（apps/nd-runtime/src/run.ts の placeInputs）。hook の出力の頭にあるときだけ当てる
const SCREEN_MARK = /^[^\n]*?": （nd-factory の画面から(?: [^\n]* が)?送った）\n/;
const HOOK_NOTICE_END = /\n<\/system-reminder>\s*$/;

/** 画面から送った文だけを取り出す。印の無い知らせは text が null。知らせの行でなければ null */
export function readHookNotice(content: string): { text: string | null } | null {
  const notice = HOOK_NOTICE.exec(content);
  if (notice === null) return null;
  const body = content.slice(notice[0].length);
  const mark = SCREEN_MARK.exec(body);
  return { text: mark === null ? null : body.slice(mark[0].length).replace(HOOK_NOTICE_END, "") };
}
