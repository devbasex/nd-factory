import { catalogEntry } from "@nd-factory/contracts/operations";
import { pluginManifest } from "@nd-factory/contracts/plugins";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import { z } from "zod";

// 検索の元の一覧の形と、写しの読み書き（docs/nd-factory/plugin-catalog.md）

export type CatalogEntry = z.infer<typeof catalogEntry>;

// 写しに持つ 1 件。manifest は、一覧の側に書かれた中身を plugin.json にする文字列。API の答えには出さない
// url は、これを持つ前の版が置いた写しには無い
const copiedEntry = z.object({ ...catalogEntry.shape, url: catalogEntry.shape.url.default(null), manifest: pluginManifest.optional() });
export type CopiedEntry = z.infer<typeof copiedEntry>;

/** 写しの置き場。source は元か、元に添えて持つものの名前。tag は中身の版。replace は、読んだ版のまま（null なら、まだ無いまま）のときだけ置き、外れたら null を返す */
export type CatalogCopies = {
  readonly read: (source: string) => Promise<{ readonly text: string; readonly tag: string } | null>;
  /** 1 行ずつ読む。大きい写しを、まとめてメモリに置かないため */
  readonly readLines: (source: string) => Promise<{ readonly lines: AsyncIterable<string>; readonly tag: string } | null>;
  readonly replace: (source: string, text: string, tag: string | null) => Promise<string | null>;
};

// 後の版が足した項目があっても読めるよう、知らない項目は落とす
const copyShape = z.object({
  // 最後に取得を始めた時刻。失敗した取得も 1 回に数える
  tried_at: z.iso.datetime(),
  // 取得した時刻と中身。1 回も取得できていなければ null
  copy: z.object({ fetched_at: z.iso.datetime(), entries: z.array(copiedEntry) }).nullable(),
});
type Copy = z.infer<typeof copyShape>;

// 元を取得する間隔と、待つ長さ。関数の期限（10 秒）の前に諦め、前の写しを返す
export const FETCH_INTERVAL_MS = 60 * 60 * 1000;
const FETCH_WAIT_MS = 6000;

/** 置き場の JSON を決めた形で読む。壊れているか形が違えば null */
export function parsedAs<T>(shape: z.ZodType<T>, text: string): T | null {
  try {
    return shape.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

/** 終わるのを ms だけ待つ。過ぎたら投げる */
export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("GitHub の読み取りが間に合わない"), { name: "CatalogFetchTimeout" })), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 写しを返し、前の取得から 1 時間が過ぎていれば取得し直す。取得の前に、始めた時刻を写しに書けた 1 つの要求だけが取得するので、
 * 並んだ要求も、取得の失敗の後の要求も、1 時間に 1 回を超えない。読めない間は前の写しを、それも無ければ null を返す
 */
export async function readThroughCopy({ copies, log, nowMs }: { readonly copies: CatalogCopies; readonly log: Logger; readonly nowMs: number }, source: CatalogEntry["source"], fetch: () => Promise<readonly CopiedEntry[]>): Promise<readonly CopiedEntry[] | null> {
  const stored = await copies.read(source);
  const held = stored === null ? null : parsedAs(copyShape, stored.text);
  const before = held?.copy ?? null;
  if (held !== null && nowMs - Date.parse(held.tried_at) < FETCH_INTERVAL_MS) return before?.entries ?? null;

  const now = new Date(nowMs).toISOString();
  const put = (copy: Copy["copy"], tag: string | null) => copies.replace(source, JSON.stringify({ tried_at: now, copy } satisfies Copy), tag);
  const claimed = await put(before, stored?.tag ?? null);
  if (claimed === null) return before?.entries ?? null;
  let entries: readonly CopiedEntry[];
  try {
    entries = await within(fetch(), FETCH_WAIT_MS);
  } catch (error) {
    log.warn("検索の元を取得できない", { source, error: errorNameOf(error), has_copy: before !== null });
    return before?.entries ?? null;
  }
  await put({ fetched_at: now, entries: [...entries] }, claimed);
  return entries;
}

/**
 * 写しから、リポジトリとコミットの SHA が同じものの、パスごとの plugin.json にする文字列を引く。取得し直さないので、見せた一覧の SHA のまま引ける。
 * 写しを読めなくても、plugin.json か SKILL.md のあるものは足せるので、無いものとして続ける
 */
export async function copiedManifests({ copies, log }: { readonly copies: CatalogCopies; readonly log: Logger }, source: CatalogEntry["source"], repository: string, commitSha: string): Promise<ReadonlyMap<string, string>> {
  const stored = await copies.read(source).catch((error: unknown) => {
    log.warn("検索の元の写しを読めない", { source, error: errorNameOf(error) });
    return null;
  });
  const entries = stored === null ? [] : (parsedAs(copyShape, stored.text)?.copy?.entries ?? []);
  return new Map(entries.flatMap(({ place, manifest }) => (manifest !== undefined && place?.repository === repository && place.commit_sha === commitSha ? [[place.path, manifest]] : [])));
}

/** 空白で区切った語が、名前か用途にすべてあるか。大文字と小文字・全角と半角は分けない */
export function matches({ name, title, description }: CatalogEntry, query: string): boolean {
  const folded = (text: string) => text.normalize("NFKC").toLowerCase();
  const text = folded([name, title.en, title.ja, description.en, description.ja].join("\n"));
  return folded(query).split(/\s+/).every((word) => text.includes(word));
}
