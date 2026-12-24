import { openAsBlob } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { receivingKeysListResponse, sessionCarryCompleteResponse, sessionCarryCreateResponse, type SessionCarryPartRequest } from "@nd-factory/contracts/machine-endpoint";
import { idOf } from "@nd-factory/contracts/ids";
import type { CarryPart } from "@nd-factory/contracts/session-carry";
import type { z } from "zod";
import type { MachineRoute } from "./client.ts";
import { verifyPeers } from "./receiving-keys.ts";
import { type CarrySealDeps, removeCarryContainer, sealCarry, type SealedCarry } from "./session-carry-seal.ts";
import { CarryRefused } from "./session-carry-git.ts";
import { readCarryWaits, removeCarryWaits, writeCarryWaits } from "./session-carry-wait.ts";
import { orMissing } from "./state.ts";

// 停止の後に、再開用のコピーを裏で作って送る（docs/nd-factory/session-move.md の「コピーの受け渡し」「コピーを作る時」）。
// API への要求は 1 本ずつ送る列（run/areas/session-carry.ts）に渡し、暗号文は署名した URL へ直に送る。
// URL とファイルの名前は、ログにも API への要求にも出さない

/** 暗号文を置く、状態ディレクトリの中の置き場。セッションごとに分け、送り終えたら消す */
const CARRIES_DIR = "session-carries";
/** 暗号文を送れないときに試す回数と、次に試すまでの長さ */
const UPLOAD_TRIES = 3;
const UPLOAD_RETRY_MS = 10_000;
const UPLOAD_MS = 30 * 60_000;
/** 1 つのコピーを作り終えるまでの上限。過ぎたらあきらめ、nd ランタイムの更新を待たせ続けない */
const MAKE_MS = 60 * 60_000;

type Send = <T>(route: MachineRoute, body: unknown, shape: z.ZodType<T>) => Promise<{ readonly data: T | null; /** 受けたか拒んだので、もう送らない */ readonly settled: boolean }>;

export type CarryMakerDeps = CarrySealDeps & {
  readonly dir: string;
  readonly machineId: string;
  /** コピーを作ってよいか（フィーチャートグル session_move が On で、一時停止もストレージの停止もしていない） */
  readonly enabled: () => boolean;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly fetch: typeof fetch;
  /** API へ送る要求ができた */
  readonly onDue: () => void;
  readonly onSent: (facts: { readonly session_id: string; readonly part: CarryPart; readonly bytes: number; readonly omitted: number }) => void;
  readonly onProblem: (kind: "session_carry_failed" | "session_carry_peer_rejected", fields: { readonly session_id: string; readonly reason: string }) => void;
  /** nd ランタイムが止まる合図 */
  readonly signal?: AbortSignal | undefined;
};

type Deferred<T> = { readonly promise: Promise<T>; readonly resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve: Deferred<T>["resolve"] = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** `work` を待つ。先に止める合図が来たら、待たずに投げる */
async function orAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason as Error);
  });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function createCarryMaker(deps: CarryMakerDeps) {
  const { dir, signal: stopping } = deps;
  type Making = { readonly generation: number; readonly abort: AbortController; readonly first: Promise<void>; readonly ended: Promise<void> };
  const making = new Map<string, Making>();
  const queue: { readonly attempt: (send: Send) => Promise<void> }[] = [];

  // ---- 休ませる側が待つファイル ----

  let files: Promise<unknown> = Promise.resolve();
  /** ファイルの読み書きを順に行う。書けなくても、休ませる側が上限まで待つだけなので続ける */
  const inOrder = async <T>(work: () => Promise<T>): Promise<T | null> => {
    const done = files.then(work).catch(() => null);
    files = done;
    return await done;
  };
  const changeWaits = async (change: (sessions: readonly string[]) => readonly string[]): Promise<void> =>
    void (await inOrder(async () => {
      const before = await readCarryWaits(dir);
      if (before !== null) await writeCarryWaits(dir, change(before));
    }));
  const dropWait = async (sessionId: string): Promise<void> => await changeWaits((all) => all.filter((one) => one !== sessionId));
  let offered = false;

  // ---- 作りかけの片付け ----

  /** 前の起動が途中で落ちて残したコンテナと暗号文を消す */
  const recovered = (async (): Promise<void> => {
    const root = join(dir, CARRIES_DIR);
    for (const name of await orMissing(readdir(root), [])) if (idOf("ses").safeParse(name).success) await removeCarryContainer(deps, name);
    await rm(root, { recursive: true, force: true });
  })().catch(() => undefined);

  // ---- 1 つのコピー ----

  /** 要求を列に並べ、答えを待つ。拒まれたら null */
  const ask = async <T>(route: MachineRoute, body: unknown, shape: z.ZodType<T>, signal: AbortSignal): Promise<T | null> => {
    const answered = deferred<T | null>();
    const item = {
      attempt: async (send: Send): Promise<void> => {
        const { data, settled } = await send(route, body, shape);
        if (settled) answered.resolve(data);
      },
    };
    queue.push(item);
    deps.onDue();
    try {
      return await orAbort(answered.promise, signal);
    } finally {
      queue.splice(queue.indexOf(item), 1);
    }
  };

  const upload = async ({ url, fields }: Extract<z.infer<typeof sessionCarryCreateResponse>, { result: "ready" }>, file: string, signal: AbortSignal): Promise<boolean> => {
    const form = new FormData();
    for (const { name, value } of fields) form.append(name, value);
    form.append("file", await openAsBlob(file));
    try {
      const response = await deps.fetch(url, { method: "POST", body: form, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(UPLOAD_MS)]) });
      await response.body?.cancel();
      return response.ok;
    } catch {
      signal.throwIfAborted();
      return false;
    }
  };

  /** 1 つの分を送る。API が受けなければ偽。送れなければ、新しい送り先を受け取って試し直す */
  const sendPart = async (request: SessionCarryPartRequest, file: string, signal: AbortSignal): Promise<boolean> => {
    for (let tries = 1; ; tries += 1) {
      const target = await ask("session_carries/create", request, sessionCarryCreateResponse, signal);
      if (target?.result !== "ready") return false;
      if (await upload(target, file, signal)) break;
      if (tries >= UPLOAD_TRIES) throw new CarryRefused("failed", "暗号文を送れない");
      await orAbort(deps.sleep(UPLOAD_RETRY_MS), signal);
    }
    const done = await ask("session_carries/complete", request, sessionCarryCompleteResponse, signal);
    if (done?.result !== "recorded") return false;
    deps.onSent({ session_id: request.session_id, part: request.part, bytes: request.bytes, omitted: request.omitted });
    return true;
  };

  const copy = async (session_id: string, generation: number, out: string, onFirst: () => void, signal: AbortSignal): Promise<void> => {
    await recovered;
    const listed = await ask("receiving_keys/list", {}, receivingKeysListResponse, signal);
    if (listed === null) return;
    const { trusted, rejected } = await verifyPeers(listed.keys);
    if (rejected.length > 0) deps.onProblem("session_carry_peer_rejected", { session_id, reason: "signature" });
    // 受け取れる所有PC が無ければ、使わないコピーを外へ出さない
    if (trusted.length === 0) return;
    const ident = { session_id, generation, created_at: new Date(deps.now()).toISOString() };
    await mkdir(out, { recursive: true, mode: 0o700 });
    const sealed: SealedCarry = await sealCarry(deps, { facts: { ...ident, machine_id: deps.machineId }, recipients: trusted.map(({ public_key }) => public_key), out, signal });
    const sizeOf = (part: CarryPart) => ({ bytes: sealed[part].bytes, omitted: sealed[part].omitted });
    const first = { ...ident, part: "first", ...sizeOf("first"), recipients: trusted.map(({ machine_id }) => machine_id) } as SessionCarryPartRequest;
    if (!(await sendPart(first, sealed.first.file, signal))) return;
    onFirst();
    // どのセッションの最初の分も、後の分より先に送る
    await orAbort(Promise.all([...making.values()].map((one) => one.first)), signal);
    await sendPart({ ...ident, part: "rest", ...sizeOf("rest") }, sealed.rest.file, signal);
  };

  /** 作っている途中なら捨て、一時のコンテナと暗号文が無くなるまで待つ */
  const release = async (sessionId: string): Promise<void> => {
    // 待った後に引くと、次に作り始めた自分を捨ててしまう
    const current = making.get(sessionId);
    current?.abort.abort();
    await recovered;
    await current?.ended;
  };

  return {
    /** 止まったとサーバーが受けたセッションの、コピーを裏で作り始める。終わりは待たない */
    make: (sessionId: string, generation: number): void => {
      if (making.get(sessionId)?.generation === generation) return;
      if (!deps.enabled() || stopping?.aborted === true) return void dropWait(sessionId);
      const before = release(sessionId);
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(MAKE_MS), ...(stopping === undefined ? [] : [stopping])]);
      const first = deferred<void>();
      const out = join(dir, CARRIES_DIR, sessionId);
      const work = async (): Promise<void> => {
        await before;
        await changeWaits((all) => [...new Set([...all, sessionId])]);
        const settle = async (): Promise<void> => {
          first.resolve();
          await dropWait(sessionId);
        };
        try {
          await copy(sessionId, generation, out, () => void settle(), signal);
        } catch (error) {
          // 誤りの文には URL とファイルの名前が入りうるので、種類だけを残す。新しい指示か停止で捨てたものは残さない
          if (!abort.signal.aborted && stopping?.aborted !== true) deps.onProblem("session_carry_failed", { session_id: sessionId, reason: error instanceof CarryRefused ? error.code : error instanceof Error ? error.name : "error" });
        } finally {
          await rm(out, { recursive: true, force: true }).catch(() => undefined);
          await settle();
          if (making.get(sessionId) === entry) making.delete(sessionId);
        }
      };
      const entry: Making = { generation, abort, first: first.promise, ended: Promise.resolve().then(work) };
      making.set(sessionId, entry);
    },
    release,
    has: (sessionId: string): boolean => making.has(sessionId),
    busy: (): boolean => making.size > 0,
    due: (): boolean => queue.length > 0,
    /** 列の先頭の要求を 1 本送る */
    exchange: async (send: Send): Promise<void> => await queue[0]?.attempt(send),
    /** 休ませる側が待つファイルを、コピーを作れる間だけ置く */
    offerWait: async (on: boolean): Promise<void> => {
      if (offered === on) return;
      offered = on;
      await inOrder(async () => await (on ? writeCarryWaits(dir, [...making.keys()]) : removeCarryWaits(dir)));
    },
    /** 休ませる側が頼んだセッション */
    waits: async (): Promise<readonly string[]> => (await inOrder(async () => await readCarryWaits(dir))) ?? [],
    dropWait,
  };
}
