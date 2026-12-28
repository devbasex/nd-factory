import { type CloudTokens, cloudTokens, type SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { SealedSecrets } from "@nd-factory/contracts/rows/local";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import type { z } from "zod";

// セッションに渡すクラウドの 1 時間の証明の受け取りと入れ替え（docs/nd-factory/detail/secrets.md の「渡し方」）。
// 始めるときに受け取って置き場へ書き、期限の 15 分前に次の分を受け取って書き替える。失敗したら 1 分ごとに、サーバーが渡さないと返したら 5 分ごとに求め直し、期限が過ぎたら置き場の証明を空にする。
// 時刻は壁の時計で比べるので、マシンが眠っていた後は、起きた直後に入れ替える。証明はメモリにだけ持ち、状態ディレクトリとログに出さない

/** 期限のこれだけ前に、次の証明を受け取る */
export const REFRESH_BEFORE_MS = 15 * 60_000;
/** 動いている間の受け取りに失敗したときの、次に試すまでの間 */
export const RETRY_MS = 60_000;
/** 動いている間にサーバーが渡さないと返したときの、次に求めるまでの間。入れ替えの 15 分のうちに 2 回求め直せる */
export const REFUSED_RETRY_MS = 5 * 60_000;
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
  /** 世代は、最後に求めたときの値 */
  session: Session;
  /** 置き場にある証明の期限。置いていないか、空にしたら null */
  expiresAtMs: number | null;
  /** 次に受け取る時刻 */
  nextAtMs: number;
  starting: Starting | null;
};

export type CloudTokenKeeperDeps = {
  now: () => number;
  /** 受け取る時刻が来た */
  onDue: () => void;
  /** 最後に受けた指示の世代。動いている間の指示でも進む。分からなければ null */
  generationOf: (sessionId: string) => number | null;
  /** セッションのコンテナが動いていないと確かめられたら真。Docker を読めなければ偽 */
  isStopped: (sessionId: string) => Promise<boolean>;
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
  /** 一時停止で凍っているセッション。受け取らず、置き場にも触れず、相手は忘れない（session-pause.md の「一時停止の間に止めるもの」） */
  let paused: ReadonlySet<string> = new Set();
  const isHeld = (entry: Entry): boolean => entry.starting === null && paused.has(entry.session.session_id);
  const active = (): Entry[] => [...entries.values()].filter((entry) => !isHeld(entry));
  const drop = (entry: Entry): void => {
    entries.delete(entry.session.session_id);
    changed();
  };

  /** 期限の過ぎた証明を空にする。受け取りは続ける */
  const emptyExpired = async (at: number): Promise<void> => {
    for (const entry of active()) {
      if (entry.expiresAtMs === null || at < entry.expiresAtMs) continue;
      entry.expiresAtMs = null;
      await deps.place(entry.session.session_id, null);
      changed();
    }
  };

  const refused = async (entry: Entry, at: number): Promise<void> => {
    if (entry.starting !== null) {
      entry.starting.resolve(false);
      return drop(entry);
    }
    // 一時の理由（世代の行き違いなど）でも断られるので、動いている間は求め直す
    entry.nextAtMs = at + REFUSED_RETRY_MS;
    const { session_id } = entry.session;
    // 止まったセッションは、始め直すときに受け取り直す。確かめている間に始め直していたら、触らない
    if ((await deps.isStopped(session_id)) && entries.get(session_id) === entry) drop(entry);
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

  /** 一時停止から戻ったセッションの証明を、期限を待たずにすぐ取り直す */
  const resume = (sessionId: string): void => {
    paused = new Set([...paused].filter((id) => id !== sessionId));
    const entry = entries.get(sessionId);
    if (entry === undefined || entry.starting !== null) return;
    entry.nextAtMs = Number.NEGATIVE_INFINITY;
    deps.onDue();
  };

  return {
    resume,
    /** 一時停止中のセッションを、今のものにそろえる。外れたセッションは、すぐ取り直す */
    follow: (sessionIds: readonly string[]): void => {
      const resumed = [...paused].filter((id) => !sessionIds.includes(id));
      paused = new Set(sessionIds);
      for (const id of resumed) resume(id);
    },
    /** 入れ替える相手と、置いた証明の期限 */
    records,
    /** 受け取るか、期限の過ぎた証明を空にする時刻が来ている */
    due: (): boolean => {
      const at = deps.now();
      return active().some((e) => at >= e.nextAtMs || (e.expiresAtMs !== null && at >= e.expiresAtMs));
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
      const entry = active().find((e) => at >= e.nextAtMs);
      if (entry === undefined) return;
      const { session_id, generation } = entry.session;
      entry.session = { session_id, generation: Math.max(generation, deps.generationOf(session_id) ?? 0) };
      const key = await createOpeningKey("cloud-tokens");
      const answer = await send({ ...entry.session, public_key: key.publicKey });
      // 待っている間に忘れたか、始め直した
      if (entries.get(entry.session.session_id) !== entry) return;
      // 待っている間に一時停止した。戻ったときに取り直す
      if (isHeld(entry)) return;
      if (answer !== null && answer.sealed === null) return await refused(entry, at);
      const tokens = answer?.sealed == null ? null : await openSealed(key, answer.sealed, cloudTokens);
      if (tokens !== null && (await deps.place(entry.session.session_id, tokens)) && entries.get(entry.session.session_id) === entry) return placed(entry, tokens, at);
      failed(entry, at);
    },
  };
}
