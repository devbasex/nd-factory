import { createWriteStream } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { idOf } from "@nd-factory/contracts/ids";
import { type SessionInstruction, sessionCarryClaimResponse, sessionCarryGetResponse, sessionCarrySettleResponse } from "@nd-factory/contracts/machine-endpoint";
import { type CarryPart, carryOmitted } from "@nd-factory/contracts/session-carry";
import { utcDateTime } from "@nd-factory/contracts/values";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { RECEIVING_KEY_FILE } from "./receiving-keys.ts";
import type { CarryFacts } from "./session-carry.ts";
import { type CarryAsks, orAbort } from "./session-carry-asks.ts";
import { CarryRefused } from "./session-carry-git.ts";
import type { CarryOmittedStore } from "./session-carry-omitted.ts";
import { type CarryOpenDeps, openCarry } from "./session-carry-open.ts";
import { CARRY_REST_MARK, type CarryRestored } from "./session-carry-restore.ts";
import { orMissing, readTextOrNull, writeFileAtomic } from "./state.ts";

// 別の PC から移ってきたセッションの、再開用のコピーを受け取って戻す（docs/nd-factory/session-move.md の「移した先での戻し方」）。最初の分は始める段階 carry で戻し、
// 後の分は、会話が動いた後に裏で受け取る。会話を起こす直前の確かめ（claim）も、ここから尋ねる。
// 受け取り先の URL・ファイルの名前・誤りの文を、ログにも API への要求にも出さない

/** 暗号文と、後の分を待つセッションの記録を置く、状態ディレクトリの中の置き場 */
const ARRIVING_DIR = "session-carry-arriving";
/** 最初の分を受け取れないときに試す回数と、次に試すまでの長さ */
const DOWNLOAD_TRIES = 3;
const DOWNLOAD_RETRY_MS = 3_000;
const DOWNLOAD_MS = 30 * 60_000;
/** 起こしてよいかの答えを待つ上限。過ぎたら起こさない */
const CLAIM_MS = 60_000;
/** 後の分がまだ届いていないときと、受け取るか戻すのに失敗したときに、次に尋ねるまでの長さ。コピーの期限が切れると、API が閉じたと答えて終わる */
const WAITING_MS = 60_000;
const FAILED_MS = 10 * 60_000;
const SHORT_MS = 60_000;

type Ident = Pick<SessionInstruction, "session_id" | "generation">;

/**
 * 後の分を待つセッション。最初の分のコピーの作った時刻と、最初の分で引き継がなかったもの。claimed は、起こしてよいか（claim）が通ったか。
 * 通る前に受け取り終えるとサーバーのコピーが消え、取りやめか失敗の後にもう一度移せない
 */
const pendingRest = z.strictObject({ created_at: utcDateTime, omitted: z.array(carryOmitted), claimed: z.boolean() });
type PendingRest = z.infer<typeof pendingRest>;

export type CarryReceiverDeps = Omit<CarryOpenDeps, "container"> & {
  readonly dir: string;
  readonly docker: CommandRunner;
  readonly containerOf: (sessionId: string) => string;
  /** API への要求を並べる列 */
  readonly asks: CarryAsks;
  /** セッションの今の世代。分からなければ null */
  readonly generationOf: (sessionId: string) => number | null;
  readonly omitted: CarryOmittedStore;
  /** フィーチャートグル session_move が On か。Off の間は、移してきたのでないセッションを確かめずに起こす */
  readonly enabled: () => boolean;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** 長さを過ぎたら止める合図。省くと本物の時計 */
  readonly timeout?: (ms: number) => AbortSignal;
  readonly fetch: typeof fetch;
  readonly onReceived: (facts: { readonly session_id: string; readonly part: CarryPart; readonly bytes: number; readonly omitted: number; readonly kept: number; readonly runs: CarryRestored["runs"] }) => void;
  readonly onProblem: (kind: "session_carry_not_received", fields: { readonly session_id: string; readonly part: CarryPart; readonly reason: string }) => void;
  /** nd ランタイムが止まる合図 */
  readonly signal?: AbortSignal | undefined;
};

type Received = { readonly file: string; readonly bytes: number; readonly facts: CarryFacts };
type Work<T> = { readonly abort: AbortController; readonly done: Promise<T> };

export type CarryReceiver = ReturnType<typeof createCarryReceiver>;

export function createCarryReceiver(deps: CarryReceiverDeps) {
  const { asks, signal: stopping, timeout = AbortSignal.timeout } = deps;
  const root = join(deps.dir, ARRIVING_DIR);
  const pendingFile = (sessionId: string): string => join(root, `${sessionId}.json`);
  const sealedFile = (sessionId: string, part: CarryPart): string => join(root, `${sessionId}.${part}.age`);
  /** 始める途中のセッションの、最初の分 */
  const firsts = new Map<string, Work<Received>>();
  /** 後の分を待つセッションと、次に尋ねてよい時刻 */
  const pending = new Map<string, PendingRest & { next: number }>();
  /** 後の分を受け取っている途中のセッション */
  const rests = new Map<string, Work<void>>();

  /** 前の起動が残した暗号文を消し、後の分を待つセッションを読み戻す */
  const recovered = (async (): Promise<void> => {
    for (const name of await orMissing(readdir(root), [])) {
      const sessionId = idOf("ses").safeParse(name.replace(/\.json$/, "")).data;
      const kept = sessionId === undefined ? null : await readTextOrNull(join(root, name));
      const read = kept === null ? undefined : pendingRest.safeParse(JSON.parse(kept)).data;
      if (sessionId === undefined || read === undefined) await rm(join(root, name), { recursive: true, force: true });
      else pending.set(sessionId, { ...read, next: 0 });
    }
  })().catch(() => undefined);

  const signalOf = (abort: AbortController): AbortSignal => AbortSignal.any([abort.signal, ...(stopping === undefined ? [] : [stopping])]);
  /** 誤りの文には URL とファイルの名前が入りうるので、種類だけを残す */
  const problem = (session_id: string, part: CarryPart, error: unknown): void => deps.onProblem("session_carry_not_received", { session_id, part, reason: error instanceof CarryRefused ? error.code : error instanceof Error ? error.name : "error" });

  // ---- 1 つの分 ----

  const save = async (url: string, bytes: number, file: string, signal: AbortSignal): Promise<void> => {
    const response = await deps.fetch(url, { redirect: "error", signal: AbortSignal.any([signal, timeout(DOWNLOAD_MS)]) });
    if (!response.ok || response.body === null) {
      await response.body?.cancel();
      throw new CarryRefused("failed", "暗号文を受け取れない");
    }
    let read = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        read += chunk.length;
        done(read > bytes ? new CarryRefused("invalid", "暗号文が、知らされた大きさを超える") : null, chunk);
      },
    });
    await mkdir(root, { recursive: true, mode: 0o700 });
    await pipeline(Readable.fromWeb(response.body as ReadableStream), count, createWriteStream(file, { mode: 0o600 }));
    if (read !== bytes) throw new CarryRefused("failed", "暗号文を最後まで受け取れない");
  };

  /** 受け取り先を尋ねて、暗号文をファイルに置く。まだ届いていないか、もう受け取れなければ、その答え */
  const download = async (ident: Ident, part: CarryPart, signal: AbortSignal): Promise<Received | "waiting" | "closed"> => {
    const { session_id, generation } = ident;
    const from = await asks.ask(session_id, "session_carries/get", { session_id, generation, part }, sessionCarryGetResponse, signal);
    if (from?.result !== "ready") return from?.result ?? "closed";
    const file = sealedFile(session_id, part);
    await save(from.url, from.bytes, file, signal);
    return { file, bytes: from.bytes, facts: { session_id: session_id as CarryFacts["session_id"], machine_id: from.machine_id, generation: from.generation, created_at: from.created_at } };
  };

  const downloadFirst = async (ident: Ident, signal: AbortSignal): Promise<Received> => {
    for (let tries = 1; ; tries += 1) {
      const got = await download(ident, "first", signal).catch((error: unknown) => {
        if (signal.aborted || tries >= DOWNLOAD_TRIES || (error instanceof CarryRefused && error.code === "invalid")) throw error;
        return null;
      });
      if (typeof got === "string") throw new CarryRefused("failed", "最初の分を受け取れない");
      if (got !== null) return got;
      await orAbort(deps.sleep(DOWNLOAD_RETRY_MS), signal);
    }
  };

  /** 受け取った暗号文を、この PC の受け取りキーで開いて、動いているコンテナへ戻す。暗号文は残さない */
  const open = async ({ file, bytes, facts }: Received, part: CarryPart, signal: AbortSignal): Promise<CarryRestored> => {
    try {
      const identity = await readTextOrNull(join(deps.dir, RECEIVING_KEY_FILE));
      if (identity === null) throw new CarryRefused("failed", "受け取りキーが無い");
      const restored = await openCarry({ exec: deps.exec, container: deps.containerOf(facts.session_id), runtime: deps.runtime }, { part, file, identity: identity.trim(), facts, signal });
      deps.onReceived({ session_id: facts.session_id, part, bytes, omitted: restored.omitted.length, kept: restored.kept, runs: restored.runs });
      return restored;
    } finally {
      await rm(file, { force: true });
    }
  };

  // ---- 後の分 ----

  const savePending = async (sessionId: string, { created_at, omitted, claimed }: PendingRest): Promise<void> => await writeFileAtomic(pendingFile(sessionId), JSON.stringify({ created_at, omitted, claimed }), 0o600);

  /** 起こしてよいと確かめたので、後の分を受け取り始めてよい。印を残せなくても会話は起こす（起動し直した後は、次に確かめるまで受け取らない） */
  const allowRest = async (sessionId: string): Promise<void> => {
    const waiting = pending.get(sessionId);
    if (waiting === undefined || waiting.claimed) return;
    const allowed = { ...waiting, claimed: true };
    pending.set(sessionId, allowed);
    await savePending(sessionId, allowed).catch((error: unknown) => problem(sessionId, "rest", error));
  };

  const forgetPending = async (sessionId: string): Promise<void> => {
    pending.delete(sessionId);
    await rm(pendingFile(sessionId), { force: true });
  };

  /** 後の分をあきらめる。会話への案内の「入れている途中」の印を外す */
  const giveUp = async (sessionId: string): Promise<void> => {
    await forgetPending(sessionId);
    await deps.docker(["exec", deps.containerOf(sessionId), "rm", "-f", `/work/${CARRY_REST_MARK}`], { timeoutMs: SHORT_MS }).catch(() => null);
  };

  const receiveRest = async (sessionId: string, waiting: PendingRest & { next: number }, signal: AbortSignal): Promise<void> => {
    const generation = deps.generationOf(sessionId);
    if (generation === null) return;
    const ident = { session_id: sessionId as Ident["session_id"], generation };
    /** 尋ねている間に新しい指示を受けた。閉じたという答えは前の世代へのものなので、次の回に尋ね直す */
    const isStale = (): boolean => deps.generationOf(sessionId) !== generation;
    const got = await download(ident, "rest", signal);
    if (got === "waiting") {
      waiting.next = deps.now() + WAITING_MS;
      return;
    }
    if (got === "closed") {
      if (isStale()) return;
      throw new CarryRefused("invalid", "後の分は、もう受け取れない");
    }
    if (got.facts.created_at !== waiting.created_at) throw new CarryRefused("invalid", "最初の分と別のコピーである");
    const restored = await open(got, "rest", signal);
    await deps.omitted.write(sessionId, [...waiting.omitted, ...restored.omitted]);
    const settled = await asks.ask(ident.session_id, "session_carries/settle", ident, sessionCarrySettleResponse, signal);
    if (settled?.result === "settled" || !isStale()) await forgetPending(sessionId);
  };

  const follow = (sessionId: string, waiting: PendingRest & { next: number }): void => {
    const abort = new AbortController();
    const signal = signalOf(abort);
    const work = async (): Promise<void> => {
      try {
        await receiveRest(sessionId, waiting, signal);
      } catch (error) {
        if (signal.aborted) return;
        problem(sessionId, "rest", error);
        waiting.next = deps.now() + FAILED_MS;
        // 壊れているか、もう受け取れないものは、試し直しても変わらない
        if (error instanceof CarryRefused && error.code === "invalid") await giveUp(sessionId).catch(() => undefined);
      } finally {
        await rm(sealedFile(sessionId, "rest"), { force: true }).catch(() => undefined);
        rests.delete(sessionId);
      }
    };
    // 走り始める前に終わっても、消してから入れない
    rests.set(sessionId, { abort, done: Promise.resolve().then(work) });
  };

  /** 受け取っている途中なら打ち切り、終わるまで待つ。後の分は、待つ記録を残すので、次に動いたときに受け取り直す */
  const release = async (sessionId: string): Promise<void> => {
    await recovered;
    const works = [firsts.get(sessionId), rests.get(sessionId)];
    firsts.delete(sessionId);
    for (const work of works) work?.abort.abort();
    await Promise.allSettled(works.map((work) => work?.done));
    await rm(sealedFile(sessionId, "first"), { force: true });
  };

  return {
    /** 最初の分を裏で受け取り始める。成否は restore で返す */
    receive: (ident: Ident): void => {
      const abort = new AbortController();
      const done = downloadFirst(ident, signalOf(abort));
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
        const { omitted } = await open(got, "first", signal);
        const waiting = { created_at: got.facts.created_at, omitted, claimed: false };
        await savePending(session_id, waiting);
        await deps.omitted.write(session_id, omitted);
        pending.set(session_id, { ...waiting, next: 0 });
      } catch (error) {
        if (!signal.aborted) problem(session_id, "first", error);
        throw error;
      } finally {
        firsts.delete(session_id);
      }
    },
    /** Claude Code とスーパーバイザーを起こしてよいか。断られるか、上限の間に答えが届かなければ偽。移してきたのでなく、フィーチャートグルが Off なら尋ねない（前の確かめの答えが届かず、後の分を待たせているセッションは尋ねる） */
    claim: async ({ session_id, generation, carry }: Ident & Pick<SessionInstruction, "carry">): Promise<boolean> => {
      await recovered;
      if (carry !== true && !deps.enabled() && pending.get(session_id)?.claimed !== false) return true;
      const signal = AbortSignal.any([timeout(CLAIM_MS), ...(stopping === undefined ? [] : [stopping])]);
      const answer = await asks.ask(session_id, "session_carries/claim", { session_id, generation }, sessionCarryClaimResponse, signal).catch(() => null);
      if (answer?.result !== "granted") return false;
      await allowRest(session_id);
      return true;
    },
    release,
    /** セッションを消すか、受け取り直す。待っている後の分と、引き継がなかったものの一覧を捨てる */
    forget: async (sessionId: string): Promise<void> => {
      await release(sessionId);
      await forgetPending(sessionId);
      await deps.omitted.remove(sessionId);
    },
    /** 動いているセッションの、まだ受け取っていない後の分を裏で受け取り始める。running は準備の途中のコンテナも含むので、起こしてよいと確かめたものだけにする。終わりは待たない */
    follow: (running: readonly string[]): void => {
      if (stopping?.aborted === true) return;
      for (const sessionId of running) {
        const waiting = pending.get(sessionId);
        if (waiting?.claimed === true && !firsts.has(sessionId) && !rests.has(sessionId) && waiting.next <= deps.now()) follow(sessionId, waiting);
      }
    },
    busy: (): boolean => firsts.size > 0 || rests.size > 0,
  };
}
