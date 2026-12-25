import type { ContextExtensionAnswered, ContextExtensionOutcome } from "@nd-factory/contracts/machine-endpoint";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { sha256Hex } from "./tail.ts";

// 会話の量の上限の延長（docs/nd-factory/context-extension.md の「コンテナの NDF と nd ランタイム」）。セッションのコンテナの中の `ndf relay context extension` で
// 待ちを読み、答えを渡す。読むのはセッションの中継（session）だけで、バトラー・ワーカー・レフェリーの会話は見ない。期限も延ばせたかも、決めるのは NDF である

/** 状態のファイルの変化を待つ上限（秒）。変わらなくても、これだけたてば読む */
const WATCH_SECONDS = 60;
/** 1 回の `ndf` を待つ上限（ミリ秒） */
const NDF_TIMEOUT_MS = 15_000;
const EXTENSION = ["relay", "context", "extension", "session"] as const;
/** NDF が状態を置くファイルの印。中身は NDF の内部の形なので読まず、変わったかだけを見る。無ければ none */
const NO_FILE = "none";
/**
 * 印が前に見た `$1` から変わるまで 1 秒ごとに見て、今の印の 1 行と `ndf` の答えを出す。
 * 印は `ndf` を打つ前に取る（打っている間の変化は、次の回が見つける）
 */
export const WATCH = `file="$HOME/.local/state/ndf/relay/wrappers/session/extension.json"
stamp() { stat -c '%i %y' "$file" 2> /dev/null || echo ${NO_FILE}; }
left=${WATCH_SECONDS}
while now=$(stamp) && [ "$now" = "$1" ] && [ "$left" -gt 0 ]; do sleep 1; left=$((left - 1)); done
echo "$now"
exec ndf ${EXTENSION.join(" ")}`;

const time = z.string().refine((text) => Number.isFinite(Date.parse(text)));
const answerOfNdf = z.object({ items: z.array(z.object({ state: z.string(), session_id: z.string().optional(), since: time.nullish(), until: time.nullish() })).min(1) });

/** NDF が答えた延長の状態。`conversation` は Claude Code の会話の ID、`wait` は始まったことのある待ち */
export type Extension = { readonly state: string; readonly conversation: string | null; readonly wait: { readonly wait_id: string; readonly until: string } | null };

/** この会話ではもう待ちが始まらない状態 */
const SETTLED: ReadonlySet<string> = new Set(["extended", "declined", "expired", "withheld"]);
export const isSettledExtension = ({ state }: Extension): boolean => SETTLED.has(state);

/** `ndf` の標準出力を読む。延長の口の無い前の版と、読めない JSON は null */
export function extensionOf(stdout: string, containerId: string): Extension | null {
  try {
    const { state, session_id, since, until } = answerOfNdf.parse(JSON.parse(stdout)).items[0]!;
    // NDF は待ちの ID を返さない。会話の ID は待つ間に自動要約で変わるので、コンテナの ID と始まった時刻から作る
    const wait = since == null || until == null ? null : { wait_id: sha256Hex(`${containerId}\n${since}`), until: new Date(until).toISOString() };
    return { state, conversation: session_id ?? null, wait };
  } catch {
    return null;
  }
}

/** 答えを待っている待ち。期限を過ぎていれば無い */
export const openWait = ({ state, wait }: Extension, nowMs: number): Extension["wait"] => (state === "waiting" && wait !== null && nowMs < Date.parse(wait.until) ? wait : null);

/** 状態が前に見た `stamp` から変わるか 60 秒たつまで待って読む。`run` はコンテナの中の `sh`。読めなければ null */
export async function watchExtension(run: CommandRunner, containerId: string, stamp: string, signal: AbortSignal): Promise<{ stamp: string; extension: Extension | null } | null> {
  const result = await run(["-c", WATCH, "sh", stamp], { timeoutMs: WATCH_SECONDS * 1000 + NDF_TIMEOUT_MS, signal }).catch(() => null);
  if (result === null) return null;
  const end = result.stdout.indexOf("\n");
  if (end < 0) return null;
  const read = { stamp: result.stdout.slice(0, end), extension: extensionOf(result.stdout.slice(end + 1), containerId) };
  // 状態のファイルがあるのに読めなかった回は、変化を見なかったことにして打ち直す
  return read.extension === null && read.stamp !== NO_FILE ? null : read;
}

/** 状態から決まる答えの結果。まだ答えを待っていれば null */
function resultOf(extension: Extension, waitId: string, nowMs: number): ContextExtensionOutcome["result"] | null {
  // 切り替わった後の会話の待ちに、古い答えを当てない
  if (extension.wait?.wait_id !== waitId) return "late";
  if (extension.state === "extended" || extension.state === "declined") return extension.state;
  return openWait(extension, nowMs) === null ? "late" : null;
}

/** 状態を読み直し、同じ待ちが続いていれば答えを渡して、結果を返す。渡せたかが分からなければ null（呼ぶ側が打ち直す）。`run` はコンテナの中の `ndf` */
export async function giveAnswer(run: CommandRunner, { session_id, wait_id, answer }: ContextExtensionAnswered, now: () => number, signal: AbortSignal): Promise<ContextExtensionOutcome["result"] | null> {
  const ask = async (more: readonly string[]): Promise<Extension | null> => {
    const result = await run([...EXTENSION, ...more], { timeoutMs: NDF_TIMEOUT_MS, signal }).catch(() => null);
    return result === null ? null : extensionOf(result.stdout, session_id);
  };
  const before = await ask([]);
  if (before === null) return null;
  const settled = resultOf(before, wait_id, now());
  if (settled !== null) return settled;
  const after = await ask(["--answer", answer]);
  return after === null ? null : resultOf(after, wait_id, now());
}
