// 中継（ndf relay）が会話を起動し直して最初に送る文の印。文は人が打った文と同じ形で会話ログに書かれるので、直前の行で見分ける。
// nd ランタイムの SessionStart の hook が標準出力に出すと、Claude Code が会話ログに attachment の行として残す。additionalContext を持たないので、Claude には渡らない

/** hook が出す 1 行 */
export const RELAY_PROMPT_MARK = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", ndFactory: "relay-prompt" } });

/** 会話ログの attachment が、この印か。次の発言は中継が送った文 */
export function isRelayPromptMark(attachment: unknown): boolean {
  if (typeof attachment !== "object" || attachment === null) return false;
  const { hookEvent, stdout } = attachment as { hookEvent?: unknown; stdout?: unknown };
  return hookEvent === "SessionStart" && typeof stdout === "string" && stdout.trim() === RELAY_PROMPT_MARK;
}
