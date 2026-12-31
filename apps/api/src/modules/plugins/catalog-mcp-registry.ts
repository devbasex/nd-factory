import { mcpServerName, mcpServerUrl } from "@nd-factory/contracts/plugins";
import type { Clock } from "@nd-factory/core/clock";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import { callHttp, type OutboundDeps } from "@nd-factory/core/outbound";
import { z } from "zod";
import { type CatalogCopies, type CatalogEntry, FETCH_INTERVAL_MS, parsedAs } from "./catalog.ts";

// 検索の元のうち、MCP Registry（docs/nd-factory/plugin-catalog.md の「MCP Registry の写し」）。全部を読むのに数分かかるので、
// 検索（registryEntries）は写しを読んで取得の関数を起こすだけにし、取得（fetchRegistry）は期限の長い関数で行う

const API = "https://registry.modelcontextprotocol.io/v0.1/servers";
const META = "io.modelcontextprotocol.registry/official";
const PAGE_ROWS = 100;
// 置き場の名前。写し・最後に取得を始めた時刻・途中まで読んだ分
const COPY = "mcp_registry";
const TRIED = `${COPY}-tried`;
const PROGRESS = `${COPY}-progress`;
// 途中まで読んだ分を残すのに要る時間と、1 回の要求の最も長い待ち（方針 http-mcp-registry の 30 秒）
const RESERVE_MS = 90_000;

const registryRow = z.object({ name: mcpServerName, title: z.string().max(2000), description: z.string().max(2000), url: mcpServerUrl });
type RegistryRow = z.infer<typeof registryRow>;
const copyHead = z.object({ fetched_at: z.iso.datetime() });
const triedShape = z.object({ tried_at: z.iso.datetime() });
const progressShape = z.object({
  // 差の起点（前の取得を始めた時刻）。全部を読むときは null
  since: z.iso.datetime().nullable(),
  started_at: z.iso.datetime(),
  // 次に読むページ。最初のページは null
  cursor: z.string().nullable(),
  is_listed: z.boolean(),
  // 名前ごとの、今の内容。写しから除くものは null
  changes: z.array(z.tuple([z.string(), registryRow.nullable()])),
  // 版の 1 つが消され、どれが最新かを引き直す名前
  recheck: z.array(z.string()),
});
type Progress = z.infer<typeof progressShape>;

const record = z.object({
  server: z.object({ name: z.string(), title: z.string().optional(), description: z.string().optional(), remotes: z.array(z.object({ type: z.string(), url: z.string().optional() })).nullish() }),
  _meta: z.object({ [META]: z.object({ status: z.string(), isLatest: z.boolean() }) }),
});
type RegistryRecord = z.infer<typeof record>;
const pageShape = z.object({ servers: z.array(record), metadata: z.object({ nextCursor: z.string().optional() }) });

// 今の内容。消されたものと、URL でつなげないもの（パッケージだけのもの・つなぐ先の決まらない URL だけのもの）は null
function rowOf({ server: { name, title, description = "", remotes }, _meta: { [META]: meta } }: RegistryRecord): RegistryRow | null {
  if (meta?.status === "deleted") return null;
  // 今の仕様の通信方式（streamable-http）を先に選ぶ
  const usable = (remotes ?? []).filter(({ url }) => mcpServerUrl.safeParse(url).success);
  const remote = usable.find(({ type }) => type === "streamable-http") ?? usable[0];
  return registryRow.safeParse({ name, title: title || name, description, url: remote?.url }).data ?? null;
}

type RegistryCopy = { readonly fetched_at: string; readonly rows: AsyncIterable<RegistryRow> };

async function* rowsIn(lines: AsyncIterable<string>): AsyncGenerator<RegistryRow> {
  for await (const line of lines) {
    const row = parsedAs(registryRow, line);
    if (row !== null) yield row;
  }
}

// 写しは、1 行目に取得を始めた時刻、2 行目から 1 件ずつの JSON を置く。8 万件（約 18 MB）あり、まとめて展開すると
// api-fn のメモリ（512 MB）の上限に近づくので、1 行ずつ読む
async function readCopy(copies: CatalogCopies): Promise<{ readonly tag: string | null; readonly copy: RegistryCopy | null }> {
  const stored = await copies.readLines(COPY);
  if (stored === null) return { tag: null, copy: null };
  const lines = stored.lines[Symbol.asyncIterator]();
  const first = await lines.next();
  const head = first.done === true ? null : parsedAs(copyHead, first.value);
  return { tag: stored.tag, copy: head === null ? null : { fetched_at: head.fetched_at, rows: rowsIn({ [Symbol.asyncIterator]: () => lines }) } };
}

const copyText = (fetched_at: string, rows: readonly RegistryRow[]): string => [{ fetched_at }, ...rows].map((line) => JSON.stringify(line)).join("\n");

async function* entriesOf(rows: AsyncIterable<RegistryRow>): AsyncGenerator<CatalogEntry> {
  for await (const row of rows) yield entryOf(row);
}

const entryOf = ({ name, title, description, url }: RegistryRow): CatalogEntry => ({ source: "mcp_registry", name, title: { en: title, ja: null }, description: { en: description, ja: null }, kind: "connector", place: null, url });

type SearchDeps = { readonly copies: CatalogCopies; readonly log: Logger; readonly nowMs: number; readonly startFetch: () => Promise<void> };

// 前に取得を始めてから 1 時間が過ぎていれば、取得の関数を起こす。始めた時刻を書けた 1 つの要求だけが起こす
async function startIfDue({ copies, nowMs, startFetch }: SearchDeps): Promise<void> {
  const stored = await copies.read(TRIED);
  const tried = stored === null ? null : parsedAs(triedShape, stored.text);
  if (tried !== null && nowMs - Date.parse(tried.tried_at) < FETCH_INTERVAL_MS) return;
  const claimed = await copies.replace(TRIED, JSON.stringify({ tried_at: new Date(nowMs).toISOString() }), stored?.tag ?? null);
  if (claimed !== null) await startFetch();
}

/** 今ある写しを返す。まだ無ければ null。古ければ取得の関数を起こすが、終わりは待たない。新しい写しは、取得が終わった後の検索から返る */
export async function registryEntries(deps: SearchDeps): Promise<AsyncIterable<CatalogEntry> | null> {
  await startIfDue(deps).catch((error: unknown) => deps.log.warn("検索の元の取得を始められない", { source: COPY, error: errorNameOf(error) }));
  const { copy } = await readCopy(deps.copies);
  return copy === null ? null : entriesOf(copy.rows);
}

type FetchDeps = { readonly copies: CatalogCopies; readonly log: Logger; readonly clock: Clock; readonly remainingMs: () => number; readonly fetch?: OutboundDeps["fetch"] };

const failure = (name: string) => Object.assign(new Error("MCP Registry を読めない"), { name });
// 途中からの続きも同じ理由で失敗するもの。読んだ分を捨て、次は初めから読む
const UNRESUMABLE = ["RegistryRejected", "RegistryEmpty"];

/** Registry の 1 つの答えを読む。無ければ null */
async function read<T>({ log, clock, fetch }: FetchDeps, url: string, shape: z.ZodType<T>): Promise<T | null> {
  const { status, body, class: outcome } = await callHttp({ method: "get", url, idempotent: true, peer: "mcp-registry" }, "http-mcp-registry", { log, clock, ...(fetch === undefined ? {} : { fetch }) });
  if (status === 404) return null;
  if (outcome !== "ok") throw failure(outcome === "rejected" ? "RegistryRejected" : "RegistryUnreachable");
  return shape.parse(body);
}

const pageUrl = ({ since, cursor }: Progress): string => {
  // 差は、最新の版だけに絞らない。最新の版が消されて前の版が最新に戻ると、前の版は「変わった」に入らず、消された版は「最新」に入らないため
  const query = new URLSearchParams({ limit: String(PAGE_ROWS), ...(since === null ? { version: "latest" } : { updated_since: since }), ...(cursor === null ? {} : { cursor }) });
  return `${API}?${query}`;
};

// 変わったものを最後まで読み、progress と changes に足していく。途中で投げても、読めた分は残る
async function readChanges(deps: FetchDeps, progress: Progress, changes: Map<string, RegistryRow | null>): Promise<void> {
  const checkTime = () => {
    if (deps.remainingMs() < RESERVE_MS) throw failure("RegistryFetchTimeout");
  };
  while (!progress.is_listed) {
    checkTime();
    const page = await read(deps, pageUrl(progress), pageShape);
    if (page === null) throw failure("RegistryRejected");
    for (const each of page.servers) {
      const { status, isLatest } = each._meta[META]!;
      if (isLatest) changes.set(each.server.name, rowOf(each));
      else if (status === "deleted") progress.recheck.push(each.server.name);
    }
    progress.cursor = page.metadata.nextCursor ?? null;
    progress.is_listed = progress.cursor === null;
  }
  for (const name of progress.recheck) {
    // 最新の版も変わっていれば、もう読めている
    if (changes.has(name)) continue;
    checkTime();
    const latest = await read(deps, `${API}/${encodeURIComponent(name)}/versions/latest`, record);
    changes.set(name, latest === null ? null : rowOf(latest));
  }
}

/**
 * MCP Registry を取得し、写しを置き換える。写しがあれば、前の取得を始めた時刻より後に変わった分だけを読んで重ねる。
 * 時間が足りないか読めなければ、前の写しを残し、読めた分を置いて終わる。次の取得が続きから読む
 */
export async function fetchRegistry(deps: FetchDeps): Promise<void> {
  const { copies, log, clock } = deps;
  const { tag, copy } = await readCopy(copies);
  const left = await copies.read(PROGRESS);
  const since = copy?.fetched_at ?? null;
  const resumed = left === null ? null : parsedAs(progressShape, left.text);
  // 写しが替わった後に残っている分は、もう重ねてある
  const progress: Progress = resumed !== null && resumed.since === since ? resumed : { since, started_at: clock.iso(), cursor: null, is_listed: false, changes: [], recheck: [] };
  const changes = new Map(progress.changes);
  try {
    await readChanges(deps, progress, changes);
    // 変わっていないものだけを、写しから足す
    const kept = [...changes.values()].filter((row) => row !== null);
    for await (const row of copy?.rows ?? []) if (!changes.has(row.name)) kept.push(row);
    // 1 件も無いのは、Registry の答えが変わったとき。空の写しからは、差を読んでも元に戻らない
    if (kept.length === 0) throw failure("RegistryEmpty");
    const replaced = await copies.replace(COPY, copyText(progress.started_at, kept), tag);
    log.info("検索の元を取得した", { source: COPY, changed: changes.size, total: kept.length, replaced: replaced !== null });
  } catch (error) {
    const name = errorNameOf(error);
    const isResumable = !UNRESUMABLE.includes(name);
    log.warn("検索の元を取得し終えていない", { source: COPY, error: name, read: changes.size, has_copy: copy !== null, resumable: isResumable });
    await copies.replace(PROGRESS, isResumable ? JSON.stringify({ ...progress, changes: [...changes] } satisfies Progress) : "null", left?.tag ?? null);
  }
}
