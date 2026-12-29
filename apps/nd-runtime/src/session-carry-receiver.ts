import { join } from "node:path";
import { type SessionInstruction, sessionCarryClaimResponse } from "@nd-factory/contracts/machine-endpoint";
import type { CarryPart } from "@nd-factory/contracts/session-carry";
import { CarryRefused } from "./session-carry-git.ts";
import { type CarryPartsDeps, createCarryParts, type Ident } from "./session-carry-parts.ts";
import { type CarryRestDeps, createCarryRest, type Work } from "./session-carry-rest.ts";

// 別の PC から移ってきたセッションの、再開用のコピーを受け取って戻す（docs/nd-factory/session-move.md の「移した先での戻し方」）。最初の分は始める段階 carry で戻し、
// 後の分は、会話が動いた後に裏で受け取る。会話を起こす直前の確かめ（claim）も、ここから尋ねる。
// 受け取り先の URL・ファイルの名前・誤りの文を、ログにも API への要求にも出さない

/** 暗号文と、後の分を待つセッションの記録を置く、状態ディレクトリの中の置き場 */
const ARRIVING_DIR = "session-carry-arriving";
/** 起こしてよいかの答えを待つ上限。過ぎたら起こさない */
const CLAIM_MS = 60_000;

export type CarryReceiverDeps = CarryPartsDeps &
  CarryRestDeps & {
    /** フィーチャートグル session_move が On か。Off の間は、移してきたのでないセッションを確かめずに起こす */
    readonly enabled: () => boolean;
    readonly onProblem: (kind: "session_carry_not_received", fields: { readonly session_id: string; readonly part: CarryPart; readonly reason: string }) => void;
    /** nd ランタイムが止まる合図 */
    readonly signal?: AbortSignal | undefined;
  };

export type CarryReceiver = ReturnType<typeof createCarryReceiver>;

export function createCarryReceiver(deps: CarryReceiverDeps) {
  const { asks, signal: stopping, timeout = AbortSignal.timeout } = deps;
  const signalOf = (abort: AbortController): AbortSignal => AbortSignal.any([abort.signal, ...(stopping === undefined ? [] : [stopping])]);
  /** 誤りの文には URL とファイルの名前が入りうるので、種類だけを残す */
  const problem = (session_id: string, part: CarryPart, error: unknown): void => deps.onProblem("session_carry_not_received", { session_id, part, reason: error instanceof CarryRefused ? error.code : error instanceof Error ? error.name : "error" });
  const root = join(deps.dir, ARRIVING_DIR);
  const parts = createCarryParts(root, deps);
  const rest = createCarryRest(root, deps, parts, { signalOf, problem });
  /** 始める途中のセッションの、最初の分 */
  const firsts = new Map<string, Work<Awaited<ReturnType<typeof parts.downloadFirst>>>>();

  /** 受け取っている途中なら打ち切り、終わるまで待つ。後の分は、待つ記録を残すので、次に動いたときに受け取り直す */
  const release = async (sessionId: string): Promise<void> => {
    await rest.recovered;
    const works = [firsts.get(sessionId), rest.workOf(sessionId)];
    firsts.delete(sessionId);
    for (const work of works) work?.abort.abort();
    await Promise.allSettled(works.map((work) => work?.done));
    await parts.discard(sessionId, "first");
  };

  return {
    /** 最初の分を裏で受け取り始める。成否は restore で返す */
    receive: (ident: Ident): void => {
      const abort = new AbortController();
      const done = parts.downloadFirst(ident, signalOf(abort));
      done.catch(() => undefined);
      firsts.set(ident.session_id, { abort, done });
    },
    /** 受け取った最初の分を、動いているコンテナの作業場所へ戻し、後の分を待つ。受け取れないか、壊れていれば CarryRefused を投げる */
    restore: async ({ session_id }: Ident): Promise<void> => {
      const first = firsts.get(session_id);
      if (first === undefined) throw new CarryRefused("failed", "最初の分を受け取り始めていない");
      const signal = signalOf(first.abort);
      try {
        const got = await first.done;
        const { omitted } = await parts.open(got, "first", signal);
        await rest.wait(session_id, { created_at: got.facts.created_at, omitted });
      } catch (error) {
        if (!signal.aborted) problem(session_id, "first", error);
        throw error;
      } finally {
        firsts.delete(session_id);
      }
    },
    /** Claude Code とスーパーバイザーを起こしてよいか。断られるか、上限の間に答えが届かなければ偽。移してきたのでなく、フィーチャートグルが Off なら尋ねない（前の確かめの答えが届かず、後の分を待たせているセッションは尋ねる） */
    claim: async ({ session_id, generation, carry }: Ident & Pick<SessionInstruction, "carry">): Promise<boolean> => {
      await rest.recovered;
      if (carry !== true && !deps.enabled() && !rest.isHeld(session_id)) return true;
      const signal = AbortSignal.any([timeout(CLAIM_MS), ...(stopping === undefined ? [] : [stopping])]);
      const answer = await asks.ask(session_id, "session_carries/claim", { session_id, generation }, sessionCarryClaimResponse, signal).catch(() => null);
      if (answer?.result !== "granted") return false;
      await rest.allow(session_id);
      return true;
    },
    release,
    /** セッションを消すか、受け取り直す。待っている後の分と、引き継がなかったものの一覧を捨てる */
    forget: async (sessionId: string): Promise<void> => {
      await release(sessionId);
      await rest.forget(sessionId);
      await deps.omitted.remove(sessionId);
    },
    /** 動いているセッションの、まだ受け取っていない後の分を裏で受け取り始める。running は準備の途中のコンテナも含むので、起こしてよいと確かめたものだけにする。終わりは待たない */
    follow: (running: readonly string[]): void => {
      if (stopping?.aborted === true) return;
      rest.follow(running.filter((sessionId) => !firsts.has(sessionId)));
    },
    busy: (): boolean => firsts.size > 0 || rest.busy(),
  };
}
