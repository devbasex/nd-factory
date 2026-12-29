import { stripVTControlCharacters } from "node:util";
import { secretShapeIn } from "@nd-factory/contracts/secret-shapes";
import { terminalWaitingKind } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { type LastTrouble, lastTrouble } from "./diagnosis-reading.ts";
import { AWAITING_FILE } from "./relay-chain.ts";
import type { ScreenMask } from "./session-secrets.ts";
import { choiceKind } from "./terminal.ts";

// 会話が始まる前に止まったセッションの、状態と端末の今の表示を読む（docs/nd-factory/stopped-session-reading.md）。
// コンテナの中で打つのは、下の 2 つの決まったコマンドだけで、頼んだ側の文は引数にも入らない。キーは送らない。
// 端末の文はコンテナへの結果にだけ入れ、サーバーへ送らず、ログにも書かない

/** 会話を待っている印（AWAITING_FILE）の中身のうち、前の会話の無い、新しい会話。ほかの中身は、再開した会話として扱う */
const NEW_CONVERSATION = "session-id";

const TEXT_MAX_BYTES = 96 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
/** 会話が始まっているか、始まる前だと確かめられない */
const STARTED = 3;
/** 印も端末も無い */
const NOTHING = 4;

/**
 * 印を確かめ、端末の今見えている分か、端末が終わっていれば今回の起動の写しを出し、もう一度印を確かめる。読む間に会話が始まれば、読んだものを捨てる終了コードで終わる。
 * 1 行目は `<出したもの> <起こし方> <写しを取った時刻（秒）>`。写しは、起こすたびに書き直される spawn.log より新しいものだけを出す。
 * 今回の開始がまだ Claude Code を起こしていなければ、印も写しも前の起動のものなので、読んだ側が段階で見分ける
 */
const PROBE = `
awaiting() { [ -f ${AWAITING_FILE} ]; }
t() { tmux -L ndf-lanes "$@" 2> /dev/null; }
if ! awaiting; then
  if t has-session -t '=session'; then exit ${STARTED}; else exit ${NOTHING}; fi
fi
how=$(head -c 16 ${AWAITING_FILE} | tr -cd 'a-z-')
copy=/work/.nd/screen.log spawned=/work/.nd/spawn.log
if text=$(t capture-pane -p -t '=session:'); then
  printf 'screen %s 0\\n%s' "\${how:-unknown}" "$text"
elif [ -f "$copy" ] && [ -s "$copy" ] && [ -f "$spawned" ] && [ "$copy" -nt "$spawned" ]; then
  printf 'copy %s %s\\n' "\${how:-unknown}" "$(stat -c %Y "$copy")"
  head -c 262144 "$copy"
else
  printf 'ended %s 0\\n' "\${how:-unknown}"
fi
awaiting || exit ${STARTED}`;

const screenKind = z.enum([...terminalWaitingKind.options, "login"]);

const stoppedTerminal = z.object({
  /** 渡すものの元。screen は端末の今の表示、copy は端末が終わる前の写し、ended は端末も写しも無い、not_launched は Claude Code をまだ起こしていない */
  source: z.enum(["screen", "copy", "ended", "not_launched"]),
  /** 選択待ちの種類と、このコマンドだけの login。選択待ちでなければ null */
  kind: screenKind.nullable(),
  /** 文を出さない理由。出すなら null */
  withheld: z.enum(["secrets_unknown", "login", "resumed", "secrets_split"]).nullable(),
  text: z.string().nullable(),
  /** 写しを取った時刻（UTC の ISO 8601） */
  copied_at: z.string().nullable(),
});
type StoppedTerminal = z.infer<typeof stoppedTerminal>;

export const stoppedSession = z.object({
  container: z.enum(["running", "stopped", "paused", "absent"]),
  /** 始める手順の途中なら、その段階 */
  step: z.string().nullable(),
  last_trouble: lastTrouble.nullable(),
  /** セッションの中継。読めないか、まだ無ければ null */
  relay: z.object({ running: z.boolean(), reason: z.string().nullable() }).nullable(),
  /** 端末。中で何も打てないコンテナなら null */
  terminal: stoppedTerminal.nullable(),
});
export type StoppedSession = z.infer<typeof stoppedSession>;

// ---- 表示の出し方 ----

/** 端末の幅で語の途中が折り返されても見つかるよう、空白と枠の線を除いてつないだ文で探す、ログインの表示 */
const LOGIN_JOINED = /loginmethod|pastecode|oauth\/|https?:\/\/\S{0,300}\/authorize/i;
/** 語の区切りの要る、ログインの表示。空白をそろえた文で探す */
const LOGIN_WORDS = /\boauth\b|\bsign(?:ing)? in\b|\b(?:one-time|device|verification|authorization|login) code\b|\benter (?:the |this |your )?code\b/i;
/** 空白と、枠の線・塗り（罫線素片とブロック要素） */
const LAYOUT = /[\s|\u2500-\u259F]+/gu;

/** 端末の行の並びの上の見た目を除いて、1 本につないだ文 */
export const joinedScreen = (text: string): string => text.replace(LAYOUT, "");

/** ログインの表示か。確認コードと URL が出るので、迷う表示も当てる */
const isLogin = (text: string): boolean => LOGIN_JOINED.test(joinedScreen(text)) || LOGIN_WORDS.test(text.replace(LAYOUT, " "));

const TOKEN_LINE = /^[\w.+/=-]+$/;
const TOKEN_TAIL = /[\w.+/=-]{8}$/;

/** 秘密の形に当たる行を伏せる。行の終わりまで続く形は、折り返した続きと、私有鍵の本体の行も伏せる */
function withoutSecretShapes(text: string): string {
  // 続きかもしれない行。形のすぐ次の行（next）は文が続いていても伏せ、その後は符号だけの行（body）を伏せる
  let runsOn: "next" | "body" | null = null;
  return text
    .split("\n")
    .map((line) => {
      const body = line.replace(/^[\s|\u2500-\u259F]+|[\s|\u2500-\u259F]+$/gu, "");
      const hit = secretShapeIn(line) !== null;
      const hidden = hit || (body !== "" && (runsOn === "next" || (runsOn === "body" && TOKEN_LINE.test(body))));
      runsOn = hit && TOKEN_TAIL.test(body) ? "next" : !hit && hidden && TOKEN_LINE.test(body) ? "body" : null;
      return hidden ? "[redacted]" : line;
    })
    .join("\n");
}

/** 制御文字と、見えない文字を除く。値の途中に挟まると、伏せる値を見つけられない */
const plainText = (raw: string): string => stripVTControlCharacters(raw).replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, "");

const limited = (text: string): string => (Buffer.byteLength(text) <= TEXT_MAX_BYTES ? text : Buffer.from(text).subarray(0, TEXT_MAX_BYTES).toString("utf8").replace(/\uFFFD+$/, ""));

/** 端末の文から、渡してよいものを決める（設計書の「表示の出し方」）。上から順に当て、最初に当たったものにする。`mask` は、渡した値が分からなければ null */
export function shownScreen(raw: string, resumed: boolean, mask: ScreenMask | null): Pick<StoppedTerminal, "kind" | "withheld" | "text"> {
  const text = plainText(raw);
  const kind: StoppedTerminal["kind"] = isLogin(text) ? "login" : choiceKind(text);
  const without = (withheld: NonNullable<StoppedTerminal["withheld"]>) => ({ kind, withheld, text: null });
  if (mask === null) return without("secrets_unknown");
  if (kind === "login") return without("login");
  // 再開した Claude Code は、会話の始まりの hook が終わる前に前の会話を描く。選択待ちは、会話が始まる前の問いなので渡す
  if (resumed && kind === null) return without("resumed");
  const masked = mask(text);
  return masked === null ? without("secrets_split") : { kind, withheld: null, text: limited(withoutSecretShapes(masked)) };
}

// ---- 読み取り ----

export type StoppedSessionReads = {
  readonly container: StoppedSession["container"];
  /** 最後に受けた始める指示の、段階と、途中か。無ければ null */
  readonly start: { readonly step: string; readonly running: boolean } | null;
  readonly lastTrouble: LastTrouble | null;
  /** 対象のコンテナの中でコマンドを打つ */
  readonly run: (command: "sh" | "ndf") => CommandRunner;
  /** 渡した値を伏せる。渡した値が分からなければ null */
  readonly mask: () => Promise<ScreenMask | null>;
};

const relayList = z.object({ items: z.array(z.object({ name: z.string(), running: z.boolean().optional(), reason: z.string().nullish() })) });

async function readRelay({ run }: StoppedSessionReads, mask: ScreenMask | null): Promise<StoppedSession["relay"]> {
  const listed = await run("ndf")(["relay", "ls"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
  if (listed?.code !== 0) return null;
  try {
    const own = relayList.parse(JSON.parse(listed.stdout)).items.find(({ name }) => name === "session");
    if (own === undefined) return null;
    return { running: own.running === true, reason: own.reason == null ? null : (mask?.(plainText(own.reason)) ?? null) };
  } catch {
    // 形の違う版の NDF。中継のほかは渡せる
    return null;
  }
}

const LAUNCH_STEP = "claude";

/** 今回の開始が、Claude Code を起こす段階の前か。段階を覚えていなければ（nd ランタイムを起こし直した後）、写しより後の失敗の段階で決める */
function isBeforeLaunch({ start, lastTrouble: trouble }: StoppedSessionReads, copiedAt: string | null): boolean {
  if (start !== null) return start.step !== LAUNCH_STEP;
  return copiedAt !== null && trouble !== null && trouble.step !== LAUNCH_STEP && trouble.at > copiedAt;
}

const NO_TEXT = { kind: null, withheld: null, text: null, copied_at: null } as const;

/** 始まる前の会話のセッションの、状態と端末。会話が始まっているか、始まる前だと確かめられなければ "started"。コンテナの中を読めなければ投げる */
export async function readStoppedSession(reads: StoppedSessionReads): Promise<StoppedSession | "started"> {
  const { container, start, lastTrouble: trouble } = reads;
  // 最後の失敗の文は、書いたときに値が分からなければ伏せていない。下で伏せ直せたときだけ入れる
  const state = { container, step: start?.running === true ? start.step : null, last_trouble: trouble === null ? null : { ...trouble, text: "" } };
  if (container !== "running") return { ...state, relay: null, terminal: null };
  const mask = await reads.mask();
  // 印の確かめを最後にするため、端末より先に読む
  const relay = await readRelay(reads, mask);
  const probed = await reads.run("sh")(["-c", PROBE], { timeoutMs: PROBE_TIMEOUT_MS });
  if (probed.code === STARTED) return "started";
  const own = { ...state, relay, last_trouble: trouble === null ? null : { ...trouble, text: mask?.(trouble.text) ?? "" } };
  const notLaunched: StoppedSession = { ...own, terminal: { source: "not_launched", ...NO_TEXT } };
  // 印は Claude Code を起こす直前に置くので、その前の段階で止まっていれば、会話はまだ始まっていない
  if (probed.code === NOTHING) return isBeforeLaunch(reads, null) ? notLaunched : "started";
  const end = probed.stdout.indexOf("\n");
  const [source, how, seconds] = probed.stdout.slice(0, end).split(" ");
  if (probed.code !== 0 || end === -1) throw Object.assign(new Error("端末を読めない"), { code: "TERMINAL_UNREADABLE" });
  const copied_at = source === "copy" ? new Date(Number(seconds) * 1_000).toISOString() : null;
  // 端末が無く、まだ起こしていなければ、残っている印と写しは前の起動のもの
  if (source !== "screen" && isBeforeLaunch(reads, copied_at)) return notLaunched;
  if (source === "ended") return { ...own, terminal: { source, ...NO_TEXT } };
  return { ...own, terminal: { source: source === "copy" ? "copy" : "screen", ...shownScreen(probed.stdout.slice(end + 1), how !== NEW_CONVERSATION, mask), copied_at } };
}
