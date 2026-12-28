import type { SealedSecrets } from "@nd-factory/contracts/rows/local";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import type { z } from "zod";
import { openSealed, REFRESH_BEFORE_MS, REFUSED_RETRY_MS, RETRY_MS } from "./session-cloud-tokens.ts";

// セッションのコンテナへ置く 1 時間の証明の、受け取りと差し替え。ミッションの証明（session-mission-tokens.ts）とコネクタの証明（session-connector-proofs.ts）が使う。
// 期限の 15 分前に次の分を受け取る。証明はセッションのコンテナの置き場にだけ書き、状態ディレクトリとログに出さない

/** 始める途中の受け取りを、送れないときに試す回数 */
const START_TRIES = 3;

type Waiting = { tries: number; readonly done: () => void };
type Entry = { readonly sessionId: string; nextAtMs: number; waiting: Waiting | null };
type Request = { readonly session_id: string; readonly generation: number; readonly public_key: string };

export type ProofKeeperDeps<T> = {
  now: () => number;
  /** 頼む時刻が来た */
  onDue: () => void;
  /** セッションの今の世代。分からなければ null */
  generationOf: (sessionId: string) => number | null;
  /** 証明をセッションのコンテナの置き場へ書く。null なら置き場ごと消す。できたら真 */
  place: (sessionId: string, issued: T | null) => Promise<boolean>;
};

/** 包む用途と、包まれた平文の形 */
type ProofKind<T> = { readonly purpose: Parameters<typeof createOpeningKey>[0]; readonly plain: z.ZodType<T> };

/** `restored` は、前の起動で証明を置いたセッション。起こし直した後は、期限を待たずに受け取り直す */
export function createProofKeeper<T extends { readonly expires_at: string }>({ purpose, plain }: ProofKind<T>, deps: ProofKeeperDeps<T>, restored: readonly string[] = []) {
  const entries = new Map<string, Entry>();
  const add = (sessionId: string, waiting: Waiting | null): void => void entries.set(sessionId, { sessionId, nextAtMs: 0, waiting });
  for (const sessionId of restored) add(sessionId, null);
  /** 始めるか止める途中のセッション。始めたと知らせるまで、`take` のほかでは頼まない */
  const held = new Set<string>();
  const next = (): Entry | undefined => [...entries.values()].find((entry) => deps.now() >= entry.nextAtMs);
  const settle = (entry: Entry): void => {
    entry.waiting?.done();
    entry.waiting = null;
  };
  const drop = (sessionId: string): boolean => {
    const entry = entries.get(sessionId);
    if (entry !== undefined) settle(entry);
    return entries.delete(sessionId);
  };

  return {
    /** 証明を頼んでいるセッション。状態ディレクトリへ残し、起こし直した後もコンテナから消せるようにする */
    sessions: (): string[] => [...entries.keys()],
    due: (): boolean => next() !== undefined,
    /** 頼む相手を、今動いているセッションにそろえる。始める途中のセッションには触らない */
    follow: (running: readonly string[]): void => {
      for (const sessionId of entries.keys()) if (!running.includes(sessionId) && !held.has(sessionId)) drop(sessionId);
      for (const sessionId of running) if (!entries.has(sessionId) && !held.has(sessionId)) add(sessionId, null);
      if (next() !== undefined) deps.onDue();
    },
    /** 始めるか止める前に、頼むのをやめ、置いた証明をコンテナから消す */
    hold: async (sessionId: string): Promise<void> => {
      held.add(sessionId);
      if (drop(sessionId)) await deps.place(sessionId, null);
    },
    /** 始める途中のセッションの最初の証明を頼む。置けたか、置けないと分かれば解け、投げない。置けなくても頼み続ける */
    take: async (sessionId: string): Promise<void> => {
      drop(sessionId);
      await new Promise<void>((done) => {
        add(sessionId, { tries: 0, done });
        deps.onDue();
      });
    },
    /** 始めたとサーバーへ知らせた。次の `follow` から頼む */
    release: (sessionId: string): void => void held.delete(sessionId),
    /** すべてのセッションで頼むのをやめ、コンテナから消す。消せなかったセッションを返す */
    clear: async (): Promise<string[]> => {
      const placed = [...entries.keys()];
      for (const sessionId of placed) drop(sessionId);
      const removed = await Promise.all(placed.map(async (sessionId) => await deps.place(sessionId, null)));
      return placed.filter((_, at) => removed[at] !== true);
    },
    /** 時刻の来た 1 つを、受け取り 1 回だけのキーペアで受け取って置く。`send` は、発行しないと返ったら sealed が null、送れなかったら null */
    exchange: async (send: (request: Request) => Promise<{ sealed: SealedSecrets | null } | null>): Promise<void> => {
      const at = deps.now();
      const entry = next();
      if (entry === undefined) return;
      const { sessionId } = entry;
      // 先に次の時刻を決め、受け取って置けたときだけ延ばす
      entry.nextAtMs = at + REFUSED_RETRY_MS;
      const generation = deps.generationOf(sessionId);
      if (generation === null) return settle(entry);
      const key = await createOpeningKey(purpose);
      const answer = await send({ session_id: sessionId, generation, public_key: key.publicKey });
      if (answer === null) {
        // 会話を始めるのを待たせているので、間を空けずに試し直す
        if (entry.waiting !== null && ++entry.waiting.tries < START_TRIES) return void (entry.nextAtMs = 0);
        entry.nextAtMs = at + RETRY_MS;
      }
      const issued = answer?.sealed == null ? null : await openSealed(key, answer.sealed, plain);
      // 待っている間にやめたセッションには置かない
      if (issued === null || entries.get(sessionId) !== entry) return settle(entry);
      const placed = await deps.place(sessionId, issued);
      // 書いている間にやめたら、書いた分を消す
      if (entries.get(sessionId) !== entry) return void (await deps.place(sessionId, null));
      // 時計がずれて期限が近すぎても、1 分より短い間で頼み直さない
      if (placed) entry.nextAtMs = Math.max(Date.parse(issued.expires_at) - REFRESH_BEFORE_MS, at + RETRY_MS);
      settle(entry);
    },
  };
}
