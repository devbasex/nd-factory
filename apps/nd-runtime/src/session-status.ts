import type { CommandRunner } from "./command.ts";
import type { SessionJobsDeps } from "./session-jobs/area.ts";
import { inMainRepo } from "./session-queues.ts";
import type { Mask } from "./session-secrets.ts";
import { type BothResult, bothRunner, maskUnknown } from "./session-shell.ts";

// 承認とキューの読み取りが、同じきっかけで打つ主リポジトリの `--status` を 1 回にし、出力を両方で使う
// （docs/nd-factory/detail/session-queues.md の「承認の読み取りと出力を共にする」）

/** 出力を共にする頼み。startedFor は読み取りが始まったきっかけの時刻。承認は伏せない出力を、キューは伏せた出力を受ける */
export type SharedRead = { readonly startedFor: number; readonly masked: boolean };
/** 打った 1 回。taken は、出力を使った読み取り（伏せた出力か） */
type StatusRead = { readonly startedFor: number; readonly taken: Set<boolean>; readonly result: Promise<BothResult> };

/** 次のきっかけで打ち直されない出力（止まったセッションの分）を捨てるまでの長さ（ミリ秒） */
const KEEP_MS = 5 * 60_000;

export type StatusReads = ReturnType<typeof createStatusReads>;

/** 打った出力を覚える所。伏せる前の出力を持つので、本体だけが持つ */
export function createStatusReads() {
  /** セッションの ID と引数ごとの、最後に打ち始めた 1 回 */
  const latest = new Map<string, StatusRead>();
  return {
    /**
     * `run` で打つか、もう一方の読み取りが同じきっかけか後のきっかけで打った出力を使う実行器。前のきっかけの出力は使わず、同じ読み取りがくり返すときも打ち直す。
     * 伏せる値が分からなければ、伏せた出力の代わりに投げる。失敗の出力は、どちらでも伏せてある
     */
    share:
      (sessionId: string, { startedFor, masked }: SharedRead, run: CommandRunner, maskOf: () => Promise<Mask | null>): CommandRunner =>
      async (args, opts) => {
        const key = JSON.stringify([sessionId, ...args]);
        let read = latest.get(key);
        if (read === undefined || read.startedFor < startedFor || read.taken.has(masked)) {
          read = { startedFor, taken: new Set(), result: bothRunner(run, maskOf)(args, opts) };
          for (const [old, { startedFor: at }] of latest) if (Math.abs(startedFor - at) > KEEP_MS) latest.delete(old);
          latest.set(key, read);
        }
        // 後のきっかけの出力を使った遅れた読み取りは数えず、そのきっかけの読み取りにも使わせる
        if (read.startedFor === startedFor) read.taken.add(masked);
        const result = await read.result;
        return masked ? (result.masked ?? maskUnknown()) : result.raw;
      },
  };
}

/** 主リポジトリの `--status` を、もう一方の読み取りと出力を共にして打つ実行器。`ndf` に渡す引数を受け、打つ場所の指定は使わない */
export const statusRunner =
  ({ sharedRunnerOf }: Pick<SessionJobsDeps, "sharedRunnerOf">, sessionId: string, shared: SharedRead): CommandRunner =>
  async (args, { cwd: _cwd, ...opts } = {}) => {
    const [command, ...inside] = inMainRepo(...args);
    return await sharedRunnerOf(sessionId, command, shared)(inside, opts);
  };
