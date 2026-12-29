import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { type SessionInstruction, sessionCarryGetResponse } from "@nd-factory/contracts/machine-endpoint";
import type { CarryFacts, CarryPart, CarryRestored } from "@nd-factory/contracts/session-carry";
import { RECEIVING_KEY_FILE } from "./receiving-keys.ts";
import { type CarryAsks, orAbort } from "./session-carry-asks.ts";
import { CarryRefused } from "./session-carry-git.ts";
import type { CarryWork } from "./session-carry-work.ts";
import { readTextOrNull } from "./state.ts";

// 再開用のコピーの 1 つの分（最初の分か後の分）を受け取り、開いて戻す。いつ受け取るかは、呼ぶ側（session-carry-receiver.ts と session-carry-rest.ts）が決める

/** 最初の分を受け取れないときに試す回数と、次に試すまでの長さ */
const DOWNLOAD_TRIES = 3;
const DOWNLOAD_RETRY_MS = 3_000;
const DOWNLOAD_MS = 30 * 60_000;

export type Ident = Pick<SessionInstruction, "session_id" | "generation">;

type Received = { readonly file: string; readonly bytes: number; readonly facts: CarryFacts };

export type CarryPartsDeps = {
  /** 開いて作業場所へ戻す仕事 */
  readonly work: Pick<CarryWork, "open">;
  readonly dir: string;
  /** API への要求を並べる列 */
  readonly asks: CarryAsks;
  readonly sleep: (ms: number) => Promise<void>;
  /** 長さを過ぎたら止める合図。省くと本物の時計 */
  readonly timeout?: (ms: number) => AbortSignal;
  readonly fetch: typeof fetch;
  readonly onReceived: (facts: { readonly session_id: string; readonly part: CarryPart; readonly bytes: number; readonly omitted: number; readonly kept: number; readonly runs: CarryRestored["runs"] }) => void;
};

export type CarryParts = ReturnType<typeof createCarryParts>;

/** `root` は、受け取った暗号文を開くまで置くディレクトリ */
export function createCarryParts(root: string, { work, dir, asks, sleep, timeout = AbortSignal.timeout, fetch, onReceived }: CarryPartsDeps) {
  const sealedFile = (sessionId: string, part: CarryPart): string => join(root, `${sessionId}.${part}.age`);

  const save = async (url: string, bytes: number, file: string, signal: AbortSignal): Promise<void> => {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([signal, timeout(DOWNLOAD_MS)]) });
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
      await orAbort(sleep(DOWNLOAD_RETRY_MS), signal);
    }
  };

  /** 受け取った暗号文を、この PC の受け取りキーで開いて、動いているコンテナへ戻す。暗号文は残さない */
  const open = async ({ file, bytes, facts }: Received, part: CarryPart, signal: AbortSignal): Promise<CarryRestored> => {
    try {
      const identity = await readTextOrNull(join(dir, RECEIVING_KEY_FILE));
      if (identity === null) throw new CarryRefused("failed", "受け取りキーが無い");
      const restored = await work.open({ part, file, identity: identity.trim(), facts, signal });
      onReceived({ session_id: facts.session_id, part, bytes, omitted: restored.omitted.length, kept: restored.kept, runs: restored.runs });
      return restored;
    } finally {
      await rm(file, { force: true });
    }
  };

  /** 残った暗号文を消す */
  const discard = async (sessionId: string, part: CarryPart): Promise<void> => await rm(sealedFile(sessionId, part), { force: true });

  return { download, downloadFirst, open, discard };
}
