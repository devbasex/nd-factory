import { missionTokenPlain } from "@nd-factory/contracts/machine-endpoint";
import type { SealedSecrets } from "@nd-factory/contracts/rows/local";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { openSealed, REFRESH_BEFORE_MS, RETRY_MS } from "./session-cloud-tokens.ts";

// 動いているミッションのセッションに渡す、ミッションの証明の受け取りと差し替え（docs/nd-factory/detail/session-containers.md の「証明の受け取りと差し替え」）。
// サーバーは動いているセッションにだけ発行するので、始めたと知らせた後に受け取る。期限の 15 分前に次の分を受け取る。
// 証明はセッションのコンテナの置き場にだけ書き、状態ディレクトリとログに出さない

/** サーバーが発行しないか、置き場に書けなかったときの、次に頼むまでの間。差し替えの 15 分のうちに 2 回やり直せる */
export const REFUSED_RETRY_MS = 5 * 60_000;

type Entry = { readonly sessionId: string; nextAtMs: number };
type Request = { readonly session_id: string; readonly generation: number; readonly public_key: string };

export type MissionTokenKeeperDeps = {
  now: () => number;
  /** 頼む時刻が来た */
  onDue: () => void;
  /** セッションの今の世代。分からなければ null */
  generationOf: (sessionId: string) => number | null;
  /** 証明をセッションのコンテナの置き場へ書く。null なら置き場ごと消す。できたら真 */
  place: (sessionId: string, token: string | null) => Promise<boolean>;
};

/** `restored` は、前の起動で証明を置いたセッション。起こし直した後は、期限を待たずに受け取り直す */
export function createMissionTokenKeeper(deps: MissionTokenKeeperDeps, restored: readonly string[] = []) {
  const entries = new Map<string, Entry>(restored.map((sessionId) => [sessionId, { sessionId, nextAtMs: 0 }]));
  /** 始めるか止める途中のセッション。始めたと知らせるまで頼まない */
  const held = new Set<string>();
  const next = (): Entry | undefined => [...entries.values()].find((entry) => deps.now() >= entry.nextAtMs);

  return {
    /** 証明を頼んでいるセッション。状態ディレクトリへ残し、起こし直した後もコンテナから消せるようにする */
    sessions: (): string[] => [...entries.keys()],
    due: (): boolean => next() !== undefined,
    /** 頼む相手を、今動いているミッションのセッションにそろえる */
    follow: (running: readonly string[]): void => {
      for (const sessionId of entries.keys()) if (!running.includes(sessionId)) entries.delete(sessionId);
      for (const sessionId of running) if (!entries.has(sessionId) && !held.has(sessionId)) entries.set(sessionId, { sessionId, nextAtMs: 0 });
      if (next() !== undefined) deps.onDue();
    },
    /** 始めるか止める前に、頼むのをやめ、置いた証明をコンテナから消す */
    hold: async (sessionId: string): Promise<void> => {
      held.add(sessionId);
      if (entries.delete(sessionId)) await deps.place(sessionId, null);
    },
    /** 始めたとサーバーへ知らせた。次の `follow` から頼む */
    release: (sessionId: string): void => void held.delete(sessionId),
    /** すべてのセッションで頼むのをやめ、コンテナから消す。消せなかったセッションを返す */
    clear: async (): Promise<string[]> => {
      const placed = [...entries.keys()];
      entries.clear();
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
      if (generation === null) return;
      const key = await createOpeningKey("mission-token");
      const answer = await send({ session_id: sessionId, generation, public_key: key.publicKey });
      if (answer === null) entry.nextAtMs = at + RETRY_MS;
      const issued = answer?.sealed == null ? null : await openSealed(key, answer.sealed, missionTokenPlain);
      // 待っている間にやめたセッションには置かない
      if (issued === null || entries.get(sessionId) !== entry) return;
      const placed = await deps.place(sessionId, issued.token);
      // 書いている間にやめたら、書いた分を消す
      if (entries.get(sessionId) !== entry) return void (await deps.place(sessionId, null));
      // 時計がずれて期限が近すぎても、1 分より短い間で頼み直さない
      if (placed) entry.nextAtMs = Math.max(Date.parse(issued.expires_at) - REFRESH_BEFORE_MS, at + RETRY_MS);
    },
  };
}
