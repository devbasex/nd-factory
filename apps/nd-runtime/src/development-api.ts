import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DevelopmentError } from "./development-github.ts";

// 開発への移行の部品（development-*.ts）が、ミッションの証明で nd-factory の API を呼ぶ口

/** シークレットとミッションの証明の置き場（session.sh の secrets と同じ） */
export const SECRETS_DIR = "/run/nd-secrets";
const TIMEOUT_MS = 30_000;

/** ミッションの証明で API を呼ぶ口。操作の表は大きいので、このコマンドを使うときだけ読む */
export async function apiOf(secrets: string, doFetch: typeof fetch) {
  const read = async (name: string): Promise<string> => {
    try {
      return (await readFile(join(secrets, "mission", name), "utf8")).trim();
    } catch (error) {
      throw new DevelopmentError("nd-factory の API を呼ぶ証明がまだ無い。少し待ってから、同じコマンドをもう一度実行する", { cause: error });
    }
  };
  const [baseUrl, header] = [await read("api"), await read("header")];
  const { createOperationClient, httpTransport } = await import("@nd-factory/contracts/client");
  const timed: typeof fetch = async (input, init) => await doFetch(input, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  return createOperationClient(httpTransport({ baseUrl, fetch: timed, token: () => Promise.resolve(header.replace(/^Authorization: Bearer /i, "")) }));
}
export type Api = Awaited<ReturnType<typeof apiOf>>;

/** 要求全体の答え */
type Reply<T> = { ok: true; results: T[] } | { ok: false; reason: string };
type Page<T> = { ok: true; items: T[]; next_cursor: string | null } | { ok: false; reason: string };

/** 要求が届いたか分からないか、サーバーが要求全体を断った。何も決まっていないので、残したキーのまま頼み直せる */
export const unknown = (what: string, cause: unknown): DevelopmentError =>
  new DevelopmentError(`${what}（${cause instanceof Error ? cause.message : String(cause)}）。同じコマンドをもう一度実行する（二重には作られない）`, { cause });

export async function callOne<T>(what: string, call: () => Promise<Reply<T>>): Promise<T> {
  let reply: Awaited<ReturnType<typeof call>>;
  try {
    reply = await call();
  } catch (error) {
    throw unknown(what, error);
  }
  const [result] = reply.ok ? reply.results : [];
  if (result === undefined) throw unknown(what, reply.ok ? "結果が無い" : reply.reason);
  return result;
}

/** 一覧を最後のページまで読む。断られたら、空とは読まずに投げる */
export async function pagesOf<T>(what: string, read: (page: { cursor?: string }) => Promise<Reply<Page<T>>>): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const page: { cursor?: string } = cursor === null ? {} : { cursor };
    const found = await callOne(what, async () => await read(page));
    if (!found.ok) throw unknown(what, found.reason);
    items.push(...found.items);
    cursor = found.next_cursor;
  } while (cursor !== null);
  return items;
}
