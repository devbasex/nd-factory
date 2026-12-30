import { join } from "node:path";
import { RELAY_ROOT } from "./collect.ts";
import { WAKE_LINE } from "@nd-factory/contracts/hook-notice";
import type { TerminalWaitingKind } from "@nd-factory/contracts/rows/local";
import type { SessionJobParams, SessionJobResult } from "@nd-factory/contracts/runtime-channel";
import type { CommandRunner } from "./command.ts";
import { messagesDir } from "./messages.ts";
import { type SessionNotice, workingPath } from "./sessions.ts";

// セッションのコンテナの端末が、人の選ぶ答えを待っているか（Claude Code のお知らせ・許可の確認など）を見る部分と、閉じてよいお知らせを Esc で閉じる部分と、応答を Esc で止める部分。
// 画面の文字は端末の中身なので、判断にだけ使い、送らず、ログにも書かない

/**
 * NDF が Claude Code を動かす tmux のセッションの名前を、会話の役ごとに。人が話す会話は session.sh の `wrapper`、依頼を捌く会話は `butler`（#1473）。
 * どちらも同じ tmux のサーバーで動く
 */
const TERMINALS = { organizer: "session", butler: "butler" } as const;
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
  const { lines, at } = choiceLines(screen);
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

/** 行の頭の印（`❯`・`│`・`⚠` など）と選択肢の番号 */
const LINE_HEAD = String.raw`^[^\p{L}\p{N}]*(?:\d+\.\s+)?`;
const lineStarting = (words: string): RegExp => new RegExp(`${LINE_HEAD}(?:${words})`, "iu");
/** 選択画面の種類を決める行の頭の語。行の途中の語では決めない（ツールの許可の選択肢には、コマンドの文が入りうる） */
const KIND_LINES: readonly (readonly [TerminalWaitingKind, RegExp])[] = [
  ["account", lineStarting(String.raw`this session belongs to another account\b`)],
  ["trust", lineStarting(String.raw`yes, i trust this folder\b|do you trust the files in this folder\b`)],
  ["permission", lineStarting(String.raw`do you want to (?:proceed|make this edit|create|overwrite|allow)\b`)],
];

/** 画面の行（枠の線を除く）と、選んでいる選択肢の行（無ければ -1）と、選択画面の最初の行 */
function choiceLines(screen: string): { lines: readonly string[]; at: number; top: number } {
  const lines = screen.split("\n").map((line) => line.replace(/^[\s│|]+/, ""));
  const at = lines.findLastIndex((line) => line.startsWith("❯"));
  return { lines, at, top: lines.findLastIndex((line, i) => i < at && RULE.test(line)) + 1 };
}

/**
 * 端末が出している選択画面の種類。選択画面でなければ null、見分けられなければ other。
 * 問いは選択肢のすぐ上に出るので、下の行から探す。ツールの許可の画面では、問いの上にコマンドやファイルの中身が並ぶ
 */
export function choiceKind(screen: string): TerminalWaitingKind | null {
  if (!awaitsChoice(screen)) return null;
  const { lines, top } = choiceLines(screen);
  for (const line of lines.slice(top).reverse()) {
    const found = KIND_LINES.find(([, words]) => words.test(line));
    if (found !== undefined) return found[0];
  }
  return "other";
}

/**
 * 端末の選択画面が、Esc で閉じてよい案内か。決めるキーの案内が「esc to close」で、選択画面（入力欄の罫線の下から、キーの案内まで）に許可・信頼の語が無いものだけ。
 * 閉じると選ばずに今の設定のままで進む。許可と信頼の確認は、人が端末で答える
 */
export function closableNotice(screen: string): boolean {
  if (!awaitsChoice(screen)) return false;
  const { lines, at, top } = choiceLines(screen);
  const keys = lines.findIndex((line, i) => i > at && CHOICE_KEYS.test(line));
  if (keys === -1 || !CLOSE_KEY.test(lines[keys] ?? "")) return false;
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
 * 役（role）の端末に、閉じてよい案内（closableNotice）が出ていれば Esc を 1 回送って閉じ、そのうえで端末が人の答えを待っている選択画面の種類を返す。待っていなければ null（#973）。
 * オーガナイザーとバトラーの端末に同じ決まりを当てる（#1473）。閉じられなかった案内は、待っているとして人へ回す。画面を読めなければ null
 */
export async function settleTerminal(tmux: CommandRunner, role: TerminalRole, wait: (ms: number) => Promise<void> = pause): Promise<TerminalWaitingKind | null> {
  const screen = await capture(tmux, role);
  if (screen === null) return null;
  const kind = choiceKind(screen);
  if (!closableNotice(screen)) return kind;
  const sent = await tmux([...TMUX, "send-keys", "-t", TERMINALS[role], "Escape"], { timeoutMs: CAPTURE_TIMEOUT_MS }).catch(() => null);
  if (sent?.code !== 0) return kind;
  await wait(CLOSE_SETTLE_MS);
  const after = await capture(tmux, role);
  return after === null ? kind : choiceKind(after);
}

/** tmux を呼ぶ関数。下の手順の頭に置く */
const TMUX_SCRIPT = `t() { tmux -L ndf-lanes "$@"; }`;
/** 会話のプロセス（$2）が端末 `terminal` の下に無ければ、終了コード `missing` で抜ける */
const underPane = (terminal: string, missing: number): string => `pane=$(t display-message -p -t ${terminal} '#{pane_pid}') && [ -n "$pane" ] || exit ${missing}
p=$2
while [ "$p" != "$pane" ]; do
  p=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$p/status") && [ "\${p:-0}" -gt 1 ] || exit ${missing}
done`;
/** 端末をさかのぼって読んでいる間はキーが届かないので、打つ前に抜ける */
const leaveScroll = (terminal: string): string => `t send-keys -t ${terminal} -X cancel 2> /dev/null`;
/** 応答を止める手順と命令を打つ手順の頭に置く（同じ会話のプロセスを、同じ決まりで確かめる） */
const UNDER_SESSION_PANE = `${TMUX_SCRIPT}
${underPane(TERMINALS.organizer, 1)}
${leaveScroll(TERMINALS.organizer)}`;

/** 会話の作業の印が無いときの、下の手順の終了コード */
const IDLE = 3;
/** 渡ったばかりの文の応答が始まる印を待つ、下の手順の回数（1 回 0.2 秒）。印は、文が会話に載るのとほぼ同時（1 秒のうち）に置かれる */
const START_WAIT_TRIES = 25;
/**
 * 会話の作業の印（$1）があるときだけ、端末に Esc を 1 回送り、印が消えるか替わるまで待つ。会話のプロセス（$2）がその端末の下に無ければ送らない
 * （同じコンテナの別の端末で始めた会話）。端末をさかのぼって読んでいる間は Esc が届かないので、先に抜ける。
 * 印が無ければ、待つ回数（$3。無ければ待たない）だけ待つ。過ぎたら何も打たずに終え、後の応答を止めない
 */
const INTERRUPT = `
left=\${3:-0}
until was=$(cat "$1" 2> /dev/null); do
  [ "$left" -gt 0 ] || exit ${IDLE}
  left=$((left - 1))
  sleep 0.2
done
${UNDER_SESSION_PANE}
t send-keys -t session Escape || exit 1
for _ in 1 2 3 4 5 6; do
  [ "$(cat "$1" 2> /dev/null)" = "$was" ] || exit 0
  sleep 1
done
exit 1`;
const INTERRUPT_TIMEOUT_MS = 15_000;

/** 会話の今の応答を止める。止めたら delivered、もう終わっていれば failed。端末に届かないか、止まったと確かめられなければ null。`starting` なら、渡ったばかりの文の応答が始まるのを短い間だけ待ち、始まらなければ failed */
export async function interruptResponse(sh: CommandRunner, notice: Pick<SessionNotice, "containerId" | "sessionId" | "process">, starting = false): Promise<"delivered" | "failed" | null> {
  if (notice.process === undefined) return null;
  const marker = workingPath(join(RELAY_ROOT, notice.containerId), notice.sessionId);
  const result = await sh(["-c", INTERRUPT, "sh", marker, String(notice.process.pid), ...(starting ? [String(START_WAIT_TRIES)] : [])], { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => null);
  if (result?.code === IDLE) return "failed";
  return result?.code === 0 ? "delivered" : null;
}

// ---- 許す命令を端末へ打ち込む（machine-inputs.md の「端末へ打ち込む決まり」） ----

/** 入力欄の頭の印。空の欄は印の後に NBSP が続く */
const PROMPT = /^❯[\s\u00a0]?/;

/**
 * 端末の入力欄に書きかけの文があるか。入力欄は、罫線に上下をはさまれ、頭が `❯` の行から始まる。欄が見つからなければ null（分からない）。
 * Claude Code 2.1.353 の空の欄は `❯` と NBSP だけだった
 */
export function terminalDraft(screen: string): boolean | null {
  const lines = screen.split("\n");
  const bottom = lines.findLastIndex((line) => RULE.test(line));
  const top = lines.findLastIndex((line, i) => i < bottom && RULE.test(line));
  const box = lines.slice(top + 1, bottom);
  if (top === -1 || !PROMPT.test(box[0] ?? "")) return null;
  return box.some((line, i) => (i === 0 ? line.replace(PROMPT, "") : line).replaceAll("\u00a0", " ").trim() !== "");
}

/** 問い（AskUserQuestion）の表示の、選択肢の行。複数選べる問いでは、番号の後に印の欄が付く */
const QUESTION_OPTION = /^(?:❯\s*)?\d+\.\s+(?:\[.\]\s+)?(.*)$/;

/**
 * 問いの表示の「ほかの回答」の欄に、書きかけの文があるか。欄は最後の選択肢で、空の間は「Type something else」と出る。
 * 問いの選択肢は 2 つ以上なので、欄を入れて 3 行に満たない表示（送る前の確かめなど）と、欄の形を確かめていない表示（この形でメモの欄のある問い）は、書きかけとしない。
 * Claude Code 2.1.358 の表示で確かめた
 */
function questionDraft(screen: string): boolean {
  const lines = screen.split("\n").map((line) => line.trim());
  const block = lines.slice(lines.findLastIndex((line) => RULE.test(line)) + 1);
  const title = block.find((line) => line !== "") ?? "";
  const labels = block.flatMap((line) => QUESTION_OPTION.exec(line)?.[1] ?? []);
  const keys = block.find((line) => /\bto navigate\b/.test(line));
  if (!/^Ask\s/.test(title) || keys === undefined || /\bnotes?\b/i.test(keys) || block.some((line) => /^notes?\s*:/i.test(line)) || labels.length < 3) return false;
  return !/^type something\b/i.test(labels.at(-1) ?? "");
}

/** メモの欄が空の間の案内の文（空白を除く）。欄を選ぶ前の文は、狭い端末では折り返す。欄を選んだ後の文は「…」で切れる */
const NOTE_HINT = "pressntoaddnotes";
const NOTE_PLACEHOLDER = "Addnotesonthisdesign…";

/**
 * 選択肢に見本が付く問いの、メモの欄（`Notes:`）に書きかけの文があるか。この問いに「ほかの回答」の欄は無い。形が合わない表示は、書きかけとしない。
 * Claude Code 2.1.337 の表示で確かめた。2.1.339 から、端末の問いに見本とメモの欄は出ない
 */
function noteDraft(screen: string): boolean {
  const lines = screen.split("\n").map((line) => line.trim());
  const bottom = lines.findLastIndex((line) => RULE.test(line));
  const top = lines.findLastIndex((line, i) => i < bottom && RULE.test(line));
  const box = lines.slice(top + 1, bottom);
  const at = box.findLastIndex((line) => line.startsWith("Notes:"));
  if (top === -1 || at === -1 || !/^❯?Chataboutthis.*ntoaddnotes/.test(compact(lines.slice(bottom + 1).join("")))) return false;
  const note = compact(box.slice(at).join("")).slice("Notes:".length);
  return note !== "" && note !== NOTE_HINT && !(note.endsWith("…") && NOTE_PLACEHOLDER.startsWith(note.slice(0, -1)));
}

/** 端末へ命令を打ってよいか。ready は打てる、wait は待つ（選択肢を出している・読めない・欄が分からない）、draft は人の書きかけがある（入力欄か、問いの「ほかの回答」の欄かメモの欄） */
export type CommandTerminal = "ready" | "wait" | "draft";

/** オーガナイザーの端末の今の表示から、命令を打ってよいかを決める */
export async function commandTerminal(tmux: CommandRunner): Promise<CommandTerminal> {
  const screen = await capture(tmux, "organizer");
  if (screen === null) return "wait";
  const draft = terminalDraft(screen);
  // 入力欄に書きかけがある間に問いが出ると、問いの下に入力欄が残る。書きかけが番号で始まると選択肢に見えるので、先に見る
  if (draft === true || questionDraft(screen) || noteDraft(screen)) return "draft";
  return draft === null || awaitsChoice(screen) ? "wait" : "ready";
}

/** 打たずに終えたときの、下の手順の終了コード。会話が作業の途中になった */
const BUSY = 3;
/** 命令の文を打った後、Enter を打てなかったときの終了コード */
const HALF = 4;
/**
 * 会話のプロセス（$2）が `session` の端末の下にあり、作業の途中の印（$1）が無いときだけ、命令（$3）を文字のまま打ってから Enter を打つ。
 * 打った文字がほかのキーに読まれないよう `-l` で送る。命令の候補の一覧が開いても、Enter は打った命令を選ぶ
 */
const TYPE_COMMAND = `
[ -e "$1" ] && exit ${BUSY}
${UNDER_SESSION_PANE}
t send-keys -t session -l -- "$3" || exit 1
sleep 0.3
t send-keys -t session Enter || exit ${HALF}`;

/**
 * 会話の端末へ命令の 1 行を打つ。typed は打った、busy と missing は打っていない（作業の途中・端末か会話のプロセスが無い）、
 * half は文字を打ったが Enter を打てなかったか、結果が分からない（打ち直さない）
 */
export async function typeCommand(sh: CommandRunner, notice: Pick<SessionNotice, "containerId" | "sessionId" | "process">, line: string): Promise<"typed" | "busy" | "missing" | "half"> {
  if (notice.process === undefined) return "missing";
  const marker = workingPath(join(RELAY_ROOT, notice.containerId), notice.sessionId);
  const result = await sh(["-c", TYPE_COMMAND, "sh", marker, String(notice.process.pid), line], { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => null);
  if (result === null) return "half";
  return result.code === 0 ? "typed" : result.code === BUSY ? "busy" : result.code === 1 ? "missing" : "half";
}

// ---- 文を受け取れない会話を起こす（machine-messages.md の「文を受け取れない会話」） ----

type WakeResult = SessionJobResult<"wake_conversation">;

/** 下の手順の終了コード。docker exec の失敗（1・126 など）と重ならない値にし、表に無いコードは unreadable とみなす */
const WAKE_CODES = { woken: 0, awake: 10, waiting: 11, working: 12, draft: 13, unreadable: 14, gone: 15, elsewhere: 16, ended: 17 } as const satisfies Partial<Record<WakeResult, number>>;
const WAKE_RESULTS = new Map(Object.entries(WAKE_CODES).map(([result, code]): [number, WakeResult] => [code, result as keyof typeof WAKE_CODES]));

/** 入力欄の折り返しと空白を除いた文。折り返しの位置は端末の幅で変わる */
const compact = (text: string): string => text.replace(/\s/g, "");

/**
 * 会話のプロセス（$2。分からなければ空）が役の端末の下にあり、文を受け取れる印（$3 の idle か busy）も作業の途中の印（$1）も無いときだけ、起こす行（$4）を打つ。
 * 印と表示の確かめと打つことを 1 つの手順で続け、調べてから打つまでに会話が動き出す行き違いを減らす。$5 は空白を除いた起こす行、$6 は起こす行の字数、$7 はすること。
 * 打つのは入力欄が空のときだけ。Enter の前に読み直し、欄が起こす行と同じときだけ Enter を打つ。人の文字が混ざれば、欄の終わりに残る起こす行だけを消す。
 * 欄が起こす行だけなら、前に Enter の前で切れたものとみなして Enter だけを打つ。打てない表示は、選択の表示かを分けるために標準出力へ返す。
 * `box` は、入力欄の文を空白と折り返しを除いて出す。欄の見つけ方は terminalDraft と同じ
 */
const wakeScript = (terminal: string): string => `
${TMUX_SCRIPT}
working=$1 marks=$3 text=$4 line=$5 count=$6 action=$7
awake() { [ -e "$marks.idle" ] || [ -e "$marks.busy" ]; }
box() {
  t capture-pane -p -t ${terminal} | awk '
    { text[NR] = $0; if (index($0, "───") == 1) { top = bottom; bottom = NR } }
    END {
      if (!top || bottom == top + 1 || index(text[top + 1], "❯") != 1) exit 1
      sub(/^❯/, "", text[top + 1])
      for (i = top + 1; i < bottom; i++) out = out text[i]
      gsub(/\u00a0/, "", out)
      gsub(/[ \\t\\r]/, "", out)
      print out
    }'
}
erase() { case "$(box)" in *"$line") t send-keys -t ${terminal} -N "$count" BSpace ;; esac; }
t has-session -t '=${terminal}' 2> /dev/null || exit ${WAKE_CODES.ended}
[ -n "$2" ] && [ -e "/proc/$2" ] || exit ${WAKE_CODES.gone}
${underPane(terminal, WAKE_CODES.elsewhere)}
awake && exit ${WAKE_CODES.awake}
case "$action" in
  look) exit ${WAKE_CODES.waiting} ;;
  clear) erase; exit ${WAKE_CODES.waiting} ;;
esac
[ -e "$working" ] && exit ${WAKE_CODES.working}
typed=$(box) || { t capture-pane -p -t ${terminal}; exit ${WAKE_CODES.unreadable}; }
case "$typed" in
  "")
    awake && exit ${WAKE_CODES.awake}
    ${leaveScroll(terminal)}
    t send-keys -t ${terminal} -l -- "$text" || exit ${WAKE_CODES.unreadable} ;;
  "$line") ;;
  *) t capture-pane -p -t ${terminal}; exit ${WAKE_CODES.draft} ;;
esac
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 0.2
  if awake; then erase; exit ${WAKE_CODES.awake}; fi
  typed=$(box) || exit ${WAKE_CODES.unreadable}
  case "$typed" in
    "$line") t send-keys -t ${terminal} Enter || exit ${WAKE_CODES.unreadable}; exit ${WAKE_CODES.woken} ;;
    *"$line") break ;;
  esac
done
erase
case "$line" in "$typed"*) exit ${WAKE_CODES.unreadable} ;; esac
exit ${WAKE_CODES.draft}`;

/**
 * 文を受け取れない会話へ起こす行を打つか、様子だけを見る（`action`）。打つ文は決まった起こす行だけで、届いた文は受け取らない。
 * 会話のプロセスが分からないときは、役の端末があるか（ended か gone か）だけが分かる
 */
export async function wakeConversation(sh: CommandRunner, notice: Pick<SessionNotice, "containerId" | "sessionId" | "process">, role: TerminalRole, action: SessionJobParams<"wake_conversation">["action"]): Promise<WakeResult> {
  const relay = join(RELAY_ROOT, notice.containerId);
  const args = [workingPath(relay, notice.sessionId), String(notice.process?.pid ?? ""), join(messagesDir(relay), notice.sessionId), WAKE_LINE, compact(WAKE_LINE), String([...WAKE_LINE].length), action];
  const result = await sh(["-c", wakeScript(TERMINALS[role]), "sh", ...args], { timeoutMs: INTERRUPT_TIMEOUT_MS }).catch(() => null);
  const found = (result === null ? undefined : WAKE_RESULTS.get(result.code ?? -1)) ?? "unreadable";
  return (found === "draft" || found === "unreadable") && awaitsChoice(result?.stdout ?? "") ? "choice" : found;
}
