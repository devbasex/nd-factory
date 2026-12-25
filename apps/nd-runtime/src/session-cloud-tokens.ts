import { type CloudTokens, cloudTokens, type SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { SealedSecrets } from "@nd-factory/contracts/rows/local";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import type { z } from "zod";

// セッションに渡すクラウドの 1 時間の証明の受け取りと入れ替え（docs/nd-factory/detail/secrets.md の「渡し方」）。
// 始めるときに受け取って置き場へ書き、期限の 15 分前に次の分を受け取って書き替える。失敗したら 1 分ごとに試し直し、期限が過ぎたら置き場の証明を空にする。
// 時刻は壁の時計で比べるので、マシンが眠っていた後は、起きた直後に入れ替える。証明はメモリにだけ持ち、状態ディレクトリとログに出さない

/** 期限のこれだけ前に、次の証明を受け取る */
export const REFRESH_BEFORE_MS = 15 * 60_000;
/** 動いている間の受け取りに失敗したときの、次に試すまでの間 */
export const RETRY_MS = 60_000;
/** 始めるときに受け取りを試す回数（シークレットの受け取りと同じ） */
const START_TRIES = 3;

/** 包まれた証明を開いて読む。開けないか、形が違えば null */
export async function openSealed<T>(key: Awaited<ReturnType<typeof createOpeningKey>>, sealed: SealedSecrets, shape: z.ZodType<T>): Promise<T | null> {
  try {
    return shape.parse(JSON.parse(await key.open(sealed)));
  } catch {
    return null;
  }
}

type Session = Pick<SessionInstruction, "session_id" | "generation">;
/** 状態ディレクトリへ残す、入れ替える相手。nd ランタイムを起こし直しても入れ替えを続けるために使う。証明は残さない */
export type CloudTokenRecord = Session & { readonly expires_at_ms: number | null };

type Starting = { tries: number; readonly resolve: (placed: boolean) => void; readonly reject: (error: Error) => void };
type Entry = {
  readonly session: Session;
  /** 置き場にある証明の期限。置いていないか、空にしたら null */
  expiresAtMs: number | null;
  /** 次に受け取る時刻。サーバーが渡さないと決めたら無限（期限に空にして忘れる） */
  nextAtMs: number;
  starting: Starting | null;
};

export type CloudTokenKeeperDeps = {
  now: () => number;
  /** 受け取る時刻が来た */
  onDue: () => void;
  /** 証明をセッションのコンテナの置き場へ書く。null なら置き場の証明を空にする。書けたら真 */
  place: (sessionId: string, tokens: CloudTokens | null) => Promise<boolean>;
  /** 入れ替える相手か期限が変わった。状態ディレクトリへ残す値は `records` で読む */
  onChange: () => void;
};

export function createCloudTokenKeeper(deps: CloudTokenKeeperDeps, restored: readonly CloudTokenRecord[] = []) {
  const entries = new Map<string, Entry>();
  for (const { session_id, generation, expires_at_ms } of restored) {
    entries.set(session_id, { session: { session_id, generation }, expiresAtMs: expires_at_ms, nextAtMs: expires_at_ms === null ? 0 : expires_at_ms - REFRESH_BEFORE_MS, starting: null });
  }
  const records = (): CloudTokenRecord[] => [...entries.values()].flatMap((e) => (e.starting === null ? [{ ...e.session, expires_at_ms: e.expiresAtMs }] : []));
  const changed = (): void => deps.onChange();
  const drop = (entry: Entry): void => {
    entries.delete(entry.session.session_id);
    changed();
  };

  /** 期限の過ぎた証明を空にする。サーバーが渡さないと決めた相手は忘れ、ほかは受け取りを続ける */
  const emptyExpired = async (at: number): Promise<void> => {
    for (const entry of [...entries.values()]) {
      if (entry.expiresAtMs === null || at < entry.expiresAtMs) continue;
      entry.expiresAtMs = null;
      await deps.place(entry.session.session_id, null);
      if (entry.nextAtMs === Number.POSITIVE_INFINITY) drop(entry);
      else changed();
    }
  };

  const refused = (entry: Entry): void => {
    entry.starting?.resolve(false);
    if (entry.starting !== null || entry.expiresAtMs === null) return drop(entry);
    // 手元の証明は期限まで使える。期限に空にしてから忘れる
    entry.nextAtMs = Number.POSITIVE_INFINITY;
  };

  const failed = (entry: Entry, at: number): void => {
    const starting = entry.starting;
    if (starting === null) {
      entry.nextAtMs = at + RETRY_MS;
      return;
    }
    starting.tries += 1;
    if (starting.tries < START_TRIES) return;
    entries.delete(entry.session.session_id);
    starting.reject(new Error("クラウドの証明を受け取れない"));
  };

  const placed = (entry: Entry, tokens: CloudTokens, at: number): void => {
    entry.expiresAtMs = Date.parse(tokens.expires_at);
    // 時計がずれて期限が近すぎても、1 分より短い間で求め直さない
    entry.nextAtMs = Math.max(entry.expiresAtMs - REFRESH_BEFORE_MS, at + RETRY_MS);
    const starting = entry.starting;
    entry.starting = null;
    starting?.resolve(true);
    changed();
  };

  return {
    /** 入れ替える相手と、置いた証明の期限 */
    records,
    /** 受け取るか、期限の過ぎた証明を空にする時刻が来ている */
    due: (): boolean => {
      const at = deps.now();
      return [...entries.values()].some((e) => at >= e.nextAtMs || (e.expiresAtMs !== null && at >= e.expiresAtMs));
    },
    /** 始める途中のセッションの最初の証明を受け取って置く。置けたら真、サーバーが渡さないと決めたら偽。受け取れなければ投げる */
    receive: (session: Session): Promise<boolean> =>
      new Promise((resolve, reject) => {
        entries.get(session.session_id)?.starting?.reject(new Error("始め直した"));
        entries.set(session.session_id, { session, expiresAtMs: null, nextAtMs: Number.NEGATIVE_INFINITY, starting: { tries: 0, resolve, reject } });
        deps.onDue();
      }),
    /** 止めるか削除するか、連携の無いまま始め直すセッションの入れ替えをやめる */
    forget: (sessionId: string): void => {
      const entry = entries.get(sessionId);
      if (entry === undefined) return;
      entry.starting?.reject(new Error("始めるのをやめた"));
      drop(entry);
    },
    /** 期限の過ぎた証明を空にし、時刻の来た 1 つを、受け取り 1 回だけのキーペアで受け取る。`send` は、渡さないと返ったら sealed が null、送れなかったら null */
    exchange: async (send: (request: Session & { public_key: string }) => Promise<{ sealed: SealedSecrets | null } | null>): Promise<void> => {
      const at = deps.now();
      await emptyExpired(at);
      const entry = [...entries.values()].find((e) => at >= e.nextAtMs);
      if (entry === undefined) return;
      const key = await createOpeningKey("cloud-tokens");
      const answer = await send({ ...entry.session, public_key: key.publicKey });
      // 待っている間に忘れたか、始め直した
      if (entries.get(entry.session.session_id) !== entry) return;
      if (answer !== null && answer.sealed === null) return refused(entry);
      const tokens = answer?.sealed == null ? null : await openSealed(key, answer.sealed, cloudTokens);
      if (tokens !== null && (await deps.place(entry.session.session_id, tokens)) && entries.get(entry.session.session_id) === entry) return placed(entry, tokens, at);
      failed(entry, at);
    },
  };
}
