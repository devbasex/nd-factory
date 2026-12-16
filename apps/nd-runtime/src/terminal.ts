import type { CommandRunner } from "./command.ts";

// セッションのコンテナの端末が、人の選ぶ答えを待っているか（Claude Code のお知らせ・許可の確認など）を見る部分。
// 画面の文字は端末の中身なので、判断にだけ使い、送らず、ログにも書かない

/** NDF が Claude Code を動かす tmux（session.sh の `wrapper` と同じ名前） */
const CAPTURE = ["-L", "ndf-lanes", "capture-pane", "-p", "-t", "session"] as const;
const CAPTURE_TIMEOUT_MS = 10_000;

/** 端末の画面が選択画面か。選択画面の間は入力欄が無いので、最後の `❯` が番号の付いた選択肢を指し、ほかの番号の選択肢も並ぶ */
export function awaitsChoice(screen: string): boolean {
  const lines = screen.split("\n").map((line) => line.replace(/^[\s│|]+/, ""));
  const selected = /^❯\s*(\d+)\.\s/.exec(lines.findLast((line) => line.startsWith("❯")) ?? "")?.[1];
  return selected !== undefined && lines.some((line) => /^\d+\.\s/.test(line) && !line.startsWith(`${selected}.`));
}

/** 端末が答えを待っているか。画面を読めなければ偽（分からないのに、待っていると出さない） */
export async function terminalAwaitsChoice(tmux: CommandRunner): Promise<boolean> {
  const result = await tmux(CAPTURE, { timeoutMs: CAPTURE_TIMEOUT_MS }).catch(() => null);
  return result?.code === 0 && awaitsChoice(result.stdout);
}
