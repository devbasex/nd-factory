import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { idOf } from "@nd-factory/contracts/ids";
import { sessionCarrySettleResponse } from "@nd-factory/contracts/machine-endpoint";
import { type CarryPart, carryOmitted } from "@nd-factory/contracts/session-carry";
import { utcDateTime } from "@nd-factory/contracts/values";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import type { CarryAsks } from "./session-carry-asks.ts";
import { CarryRefused } from "./session-carry-git.ts";
import type { CarryOmittedStore } from "./session-carry-omitted.ts";
import type { CarryParts, Ident } from "./session-carry-parts.ts";
import { CARRY_REST_MARK } from "./session-carry-restore.ts";
import { orMissing, readTextOrNull, writeFileAtomic } from "./state.ts";

// 再開用のコピーの後の分を、会話が動いた後に裏で受け取る。待つ記録を状態ディレクトリに残し、起動し直しても続ける

/** 後の分がまだ届いていないときと、受け取るか戻すのに失敗したときに、次に尋ねるまでの長さ。コピーの期限が切れると、API が閉じたと答えて終わる */
const WAITING_MS = 60_000;
const FAILED_MS = 10 * 60_000;
const SHORT_MS = 60_000;

/**
 * 後の分を待つセッション。最初の分のコピーの作った時刻と、最初の分で引き継がなかったもの。claimed は、起こしてよいか（claim）が通ったか。
 * 通る前に受け取り終えるとサーバーのコピーが消え、取りやめか失敗の後にもう一度移せない
 */
const pendingRest = z.strictObject({ created_at: utcDateTime, omitted: z.array(carryOmitted), claimed: z.boolean() });
type PendingRest = z.infer<typeof pendingRest>;
/** next は、次に尋ねてよい時刻 */
type WaitingRest = PendingRest & { next: number };

/** 裏の受け取りと、打ち切る口 */
export type Work<T> = { readonly abort: AbortController; readonly done: Promise<T> };

export type CarryRestDeps = {
  readonly docker: CommandRunner;
  readonly containerOf: (sessionId: string) => string;
  /** API への要求を並べる列 */
  readonly asks: CarryAsks;
  /** セッションの今の世代。分からなければ null */
  readonly generationOf: (sessionId: string) => number | null;
  readonly omitted: CarryOmittedStore;
  readonly now: () => number;
};

/** 受け取りの共通の口。signalOf は nd ランタイムが止まる合図も合わせ、problem は受け取れなかった理由を知らせる */
export type CarryRestHooks = {
  readonly signalOf: (abort: AbortController) => AbortSignal;
  readonly problem: (sessionId: string, part: CarryPart, error: unknown) => void;
};

/** 後の分を待つセッションの記録。`root` に 1 セッション 1 ファイルで置く */
function createPendingRests(root: string, omittedStore: CarryOmittedStore, problem: CarryRestHooks["problem"]) {
  const pendingFile = (sessionId: string): string => join(root, `${sessionId}.json`);
  const pending = new Map<string, WaitingRest>();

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

  const save = async (sessionId: string, { created_at, omitted, claimed }: PendingRest): Promise<void> => await writeFileAtomic(pendingFile(sessionId), JSON.stringify({ created_at, omitted, claimed }), 0o600);

  /** 起こしてよいと確かめたので、後の分を受け取り始めてよい。印を残せなくても会話は起こす（起動し直した後は、次に確かめるまで受け取らない） */
  const allow = async (sessionId: string): Promise<void> => {
    const waiting = pending.get(sessionId);
    if (waiting === undefined || waiting.claimed) return;
    const allowed = { ...waiting, claimed: true };
    pending.set(sessionId, allowed);
    await save(sessionId, allowed).catch((error: unknown) => problem(sessionId, "rest", error));
  };

  const forget = async (sessionId: string): Promise<void> => {
    pending.delete(sessionId);
    await rm(pendingFile(sessionId), { force: true });
  };

  /** 最初の分を戻したので、引き継がなかったものの一覧を残し、後の分を待つ。起こしてよいと確かめるまでは受け取り始めない */
  const wait = async (sessionId: string, first: Pick<PendingRest, "created_at" | "omitted">): Promise<void> => {
    const waiting = { ...first, claimed: false };
    await save(sessionId, waiting);
    await omittedStore.write(sessionId, first.omitted);
    pending.set(sessionId, { ...waiting, next: 0 });
  };

  return { recovered, wait, allow, forget, get: (sessionId: string): WaitingRest | undefined => pending.get(sessionId) };
}

/** `root` は、後の分を待つセッションの記録を置くディレクトリ */
export function createCarryRest(root: string, { docker, containerOf, asks, generationOf, omitted: omittedStore, now }: CarryRestDeps, parts: CarryParts, { signalOf, problem }: CarryRestHooks) {
  const pending = createPendingRests(root, omittedStore, problem);
  /** 後の分を受け取っている途中のセッション */
  const rests = new Map<string, Work<void>>();

  /** 後の分をあきらめる。会話への案内の「入れている途中」の印を外す */
  const giveUp = async (sessionId: string): Promise<void> => {
    await pending.forget(sessionId);
    await docker(["exec", containerOf(sessionId), "rm", "-f", `/work/${CARRY_REST_MARK}`], { timeoutMs: SHORT_MS }).catch(() => null);
  };

  const receiveRest = async (sessionId: string, waiting: WaitingRest, signal: AbortSignal): Promise<void> => {
    const generation = generationOf(sessionId);
    if (generation === null) return;
    const ident = { session_id: sessionId as Ident["session_id"], generation };
    /** 尋ねている間に新しい指示を受けた。閉じたという答えは前の世代へのものなので、次の回に尋ね直す */
    const isStale = (): boolean => generationOf(sessionId) !== generation;
    const got = await parts.download(ident, "rest", signal);
    if (got === "waiting") {
      waiting.next = now() + WAITING_MS;
      return;
    }
    if (got === "closed") {
      if (isStale()) return;
      throw new CarryRefused("invalid", "後の分は、もう受け取れない");
    }
    if (got.facts.created_at !== waiting.created_at) throw new CarryRefused("invalid", "最初の分と別のコピーである");
    const restored = await parts.open(got, "rest", signal);
    await omittedStore.write(sessionId, [...waiting.omitted, ...restored.omitted]);
    const settled = await asks.ask(ident.session_id, "session_carries/settle", ident, sessionCarrySettleResponse, signal);
    if (settled?.result === "settled" || !isStale()) await pending.forget(sessionId);
  };

  const start = (sessionId: string, waiting: WaitingRest): void => {
    const abort = new AbortController();
    const signal = signalOf(abort);
    const work = async (): Promise<void> => {
      try {
        await receiveRest(sessionId, waiting, signal);
      } catch (error) {
        if (signal.aborted) return;
        problem(sessionId, "rest", error);
        waiting.next = now() + FAILED_MS;
        // 壊れているか、もう受け取れないものは、試し直しても変わらない
        if (error instanceof CarryRefused && error.code === "invalid") await giveUp(sessionId).catch(() => undefined);
      } finally {
        await parts.discard(sessionId, "rest").catch(() => undefined);
        rests.delete(sessionId);
      }
    };
    // 走り始める前に終わっても、消してから入れない
    rests.set(sessionId, { abort, done: Promise.resolve().then(work) });
  };

  return {
    /** 前の起動が残した記録を読み戻し終えた */
    recovered: pending.recovered,
    wait: pending.wait,
    /** 起こしてよいと確かめるまで、後の分を待たせているか */
    isHeld: (sessionId: string): boolean => pending.get(sessionId)?.claimed === false,
    allow: pending.allow,
    forget: pending.forget,
    /** 起こしてよいと確かめたもののうち、次に尋ねてよいものを、裏で受け取り始める。終わりは待たない */
    follow: (sessionIds: readonly string[]): void => {
      for (const sessionId of sessionIds) {
        const waiting = pending.get(sessionId);
        if (waiting?.claimed === true && !rests.has(sessionId) && waiting.next <= now()) start(sessionId, waiting);
      }
    },
    workOf: (sessionId: string): Work<void> | undefined => rests.get(sessionId),
    busy: (): boolean => rests.size > 0,
  };
}
