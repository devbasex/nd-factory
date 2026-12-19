import { join } from "node:path";
import { RELAY_ROOT } from "./collect.ts";
import type { CommandRunner } from "./command.ts";
import { type SessionNotice, workingPath } from "./sessions.ts";

// セッションのコンテナの端末が、人の選ぶ答えを待っているか（Claude Code のお知らせ・許可の確認など）を見る部分と、閉じてよいお知らせを Esc で閉じる部分と、応答を Esc で止める部分。
// 画面の文字は端末の中身なので、判断にだけ使い、送らず、ログにも書かない

/**
 * NDF が Claude Code を動かす tmux のセッションの名前を、会話の役ごとに。人が話す会話は session.sh の `wrapper`、依頼を捌く会話は `butler`（#1473）。
 * どちらも同じ tmux のサーバーで動く
 */
export const TERMINALS = { organizer: "session", butler: "butler" } as const;
export type TerminalRole = keyof typeof TERMINALS;
/** 会話の役（LocalRole）が動く端末。バトラーのほかはオーガナイザーの端末とする */
export const terminalRoleOf = (role: string | undefined): TerminalRole => (role === "butler" ? "butler" : "organizer");
const TMUX = ["-L", "ndf-lanes"] as const;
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

/** 閉じてよい案内の、決めるキーの案内。Claude Code の版ごとのお知らせ（「Autocompact now defaults to 400k tokens」など）は Esc で閉じる。許可と信頼の確認は「esc to cancel」 */
const CLOSE_KEY = /\besc to close\b/i;
/** 選択画面に出れば、閉じずに人へ回す語（ツールの許可・フォルダの信頼の確認）。迷う画面は閉じない */
const GUARDED = /\b(trust|permission|allow|approve|proceed|do you want)/i;

/**
 * 端末の選択画面が、Esc で閉じてよい案内か。決めるキーの案内が「esc to close」で、選択画面（入力欄の罫線の下から、キーの案内まで）に許可・信頼の語が無いものだけ。
 * 閉じると選ばずに今の設定のままで進む。許可と信頼の確認は、人が端末で答える
 */
export function closableNotice(screen: string): boolean {
  if (!awaitsChoice(screen)) return false;
  const lines = screen.split("\n").map((line) => line.replace(/^[\s│|]+/, ""));
  const at = lines.findLastIndex((line) => line.startsWith("❯"));
  const keys = lines.findIndex((line, i) => i > at && CHOICE_KEYS.test(line));
  if (keys === -1 || !CLOSE_KEY.test(lines[keys] ?? "")) return false;
  const top = lines.findLastIndex((line, i) => i < at && RULE.test(line)) + 1;
  return !lines.slice(top, keys + 1).some((line) => GUARDED.test(line));
}

const capture = async (tmux: CommandRunner, role: TerminalRole): Promise<string | null> => {
  const result = await tmux([...TMUX, "capture-pane", "-p", "-t", TERMINALS[role]], { timeoutMs: CAPTURE_TIMEOUT_MS }).catch(() => null);
  return result?.code === 0 ? result.stdout : null;
};

/** 役（role）の端末が答えを待っているか。画面を読めなければ偽（分からないのに、待っていると出さない） */
export async function terminalAwaitsChoice(tmux: CommandRunner, role: TerminalRole): Promise<boolean> {
  const screen = await capture(tmux, role);
  return screen !== null && awaitsChoice(screen);
}

/** Esc を送ってから、画面を読み直すまでの間 */
const CLOSE_SETTLE_MS = 500;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 役（role）の端末に、閉じてよい案内（closableNotice）が出ていれば Esc を 1 回送って閉じ、そのうえで端末が人の答えを待っているかを返す（#973）。
 * オーガナイザーとバトラーの端末に同じ決まりを当てる（#1473）。閉じられなかった案内は、待っているとして人へ回す。画面を読めなければ偽
 */
export async function settleTerminal(tmux: CommandRunner, role: TerminalRole, wait: (ms: number) => Promise<void> = pause): Promise<boolean> {
  const screen = await capture(tmux, role);
  if (screen === null) return false;
  if (!closableNotice(screen)) return awaitsChoice(screen);
  const sent = await tmux([...TMUX, "send-keys", "-t", TERMINALS[role], "Escape"], { timeoutMs: CAPTURE_TIMEOUT_MS }).catch(() => null);
  if (sent?.code !== 0) return true;
  await wait(CLOSE_SETTLE_MS);
  const after = await capture(tmux, role);
  return after === null || awaitsChoice(after);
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
