import { join } from "node:path";
import { RELAY_ROOT } from "./collect.ts";
import type { CommandRunner } from "./command.ts";
import { type SessionNotice, workingPath } from "./sessions.ts";

// セッションのコンテナの端末が、人の選ぶ答えを待っているか（Claude Code のお知らせ・許可の確認など）を見る部分と、応答を Esc で止める部分。
// 画面の文字は端末の中身なので、判断にだけ使い、送らず、ログにも書かない

/** NDF が Claude Code を動かす tmux（session.sh の `wrapper` と同じ名前） */
const CAPTURE = ["-L", "ndf-lanes", "capture-pane", "-p", "-t", "session"] as const;
const CAPTURE_TIMEOUT_MS = 10_000;

/** 入力欄の下の罫線 */
const RULE = /^─{3}/;
/** 番号の無い選択画面の、下の案内（「enter to confirm · esc to cancel」など）。session.sh の `blocked` も同じ文で見分ける */
const CHOICE_KEYS = /\benter to \w/i;

/**
 * 端末の画面が選択画面か。選択画面の間は入力欄が無いので、最後の `❯` が選択肢を指す。番号の付いた選択肢は、ほかの番号が並ぶことで見分け、
 * 番号の無いもの（フォルダの信頼など）は、間に罫線をはさまずに決めるキーの案内が続くことで見分ける。入力欄は、すぐ下に罫線がある
 */
export function awaitsChoice(screen: string): boolean {
  const lines = screen.split("\n").map((line) => line.replace(/^[\s│|]+/, ""));
  const at = lines.findLastIndex((line) => line.startsWith("❯"));
  if (at === -1) return false;
  const selected = /^❯\s*(\d+)\.\s/.exec(lines[at] ?? "")?.[1];
  if (selected !== undefined) return lines.some((line) => /^\d+\.\s/.test(line) && !line.startsWith(`${selected}.`));
  const below = lines.slice(at + 1);
  const keys = below.findIndex((line) => CHOICE_KEYS.test(line));
  return keys !== -1 && !below.slice(0, keys).some((line) => RULE.test(line));
}

/** 端末が答えを待っているか。画面を読めなければ偽（分からないのに、待っていると出さない） */
export async function terminalAwaitsChoice(tmux: CommandRunner): Promise<boolean> {
  const result = await tmux(CAPTURE, { timeoutMs: CAPTURE_TIMEOUT_MS }).catch(() => null);
  return result?.code === 0 && awaitsChoice(result.stdout);
}

/** 会話の作業の印が無いときの、下の手順の終了コード */
const IDLE = 3;
/**
 * 会話の作業の印（$1）があるときだけ、端末に Esc を 1 回送り、印が消えるか替わるまで待つ。会話のプロセス（$2）がその端末の下に無ければ送らない
 * （同じコンテナの別の端末で始めた会話）。端末をさかのぼって読んでいる間は Esc が届かないので、先に抜ける
 */
const INTERRUPT = `
was=$(cat "$1" 2> /dev/null) || exit ${IDLE}
t() { tmux -L ndf-lanes "$@"; }
pane=$(t display-message -p -t session '#{pane_pid}') && [ -n "$pane" ] || exit 1
p=$2
while [ "$p" != "$pane" ]; do
  p=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$p/status") && [ "\${p:-0}" -gt 1 ] || exit 1
done
t send-keys -t session -X cancel 2> /dev/null
t send-keys -t session Escape || exit 1
for _ in 1 2 3 4 5 6; do
  [ "$(cat "$1" 2> /dev/null)" = "$was" ] || exit 0
  sleep 1
done
exit 1`;
const INTERRUPT_TIMEOUT_MS = 15_000;

/** 会話の今の応答を止める。止めたら delivered、もう終わっていれば failed。端末に届かないか、止まったと確かめられなければ null */
export async function interruptResponse(sh: CommandRunner, notice: Pick<SessionNotice, "containerId" | "sessionId" | "process">): Promise<"delivered" | "failed" | null> {
  if (notice.process === undefined) return null;
  const marker = workingPath(join(RELAY_ROOT, notice.containerId), notice.sessionId);
  const result = await sh(["-c", INTERRUPT, "sh", marker, String(notice.process.pid)], { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => null);
  if (result?.code === IDLE) return "failed";
  return result?.code === 0 ? "delivered" : null;
}
