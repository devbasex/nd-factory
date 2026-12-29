import { DIAGNOSIS_HEARTBEAT_OPERATION, DIAGNOSIS_LOG_FIELDS as F, diagnosisRequest } from "@nd-factory/contracts/server-diagnosis";
import { SERVED_TABLE_PURPOSES } from "@nd-factory/contracts/tables";
import type { DiagnosisConfig } from "./config.ts";
import type { DailyMetric, DiagnosisSource, QueryRow } from "./source.ts";

// 診断の関数の中身（docs/nd-factory/server-diagnosis.md）。決まった集計だけを流し、返す前に値の形を 1 つずつ照らす。
// クエリは行の本文を選ばない。本文を選ぶか、照らさない値を返すと、ほかのチームの ID が確認のロールへ渡る

/** 1 日（UTC）に呼べる回数。5 つの種類とすべてのセッションの分を合わせる */
export const DAILY_LIMIT = 30;
/** 1 回に返す行の数 */
export const MAX_ROWS = 1_000;
// クエリが返せる行の数の上限。形に当たらない値をまとめる前の数なので、返す数より多く取る
const QUERY_ROWS = 10_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_RANGE_MS = DAY_MS;
// ログの保持の期限（log-retention.ts）と同じ
const MAX_AGE_MS = 30 * DAY_MS;
const FINE_RANGE_MS = 3 * HOUR_MS;
const WRITTEN_DAYS = 7;

type Refusal = "invalid_request" | "daily_limit" | "query_failed";
type Range = { readonly from: number; readonly to: number };
type Request = { readonly kind: "failures" | "changes" | "reads" | "writes"; readonly range: Range } | { readonly kind: "storage" };
type Found = { readonly rows: readonly object[]; readonly truncated: boolean; readonly bytesScanned: number; readonly more?: object };

export type DiagnosisDeps = {
  readonly source: DiagnosisSource;
  readonly config: DiagnosisConfig;
  readonly now: () => number;
  readonly log: (line: object) => void;
};

export async function diagnose(event: unknown, deps: DiagnosisDeps): Promise<object> {
  const now = deps.now();
  const request = readRequest(event, now);
  if (request === null) return refuse(deps, "invalid_request");
  // 関数のログの末尾は呼び手へ返せるので、クエリの結果と AWS の失敗の文を書かない
  const asked = { kind: request.kind, ...("range" in request ? { from: utc(request.range.from), to: utc(request.range.to) } : {}) };
  try {
    const tomorrow = Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
    const used = await deps.source.countCall(new Date(now).toISOString().slice(0, 10), DAILY_LIMIT, tomorrow / 1000 + DAY_MS / 1000);
    if (used === null) return refuse(deps, "daily_limit", asked, { resets_at: utc(tomorrow) });
    const { rows, truncated, bytesScanned, more } = request.kind === "storage" ? await readStorage(deps, now) : await READERS[request.kind](deps, request.range);
    deps.log({ ...asked, rows: rows.length, bytes_scanned: bytesScanned });
    return { kind: request.kind, rows, ...more, truncated, remaining_today: DAILY_LIMIT - used };
  } catch (error) {
    // 失敗の文はアカウント ID を含むので、形を照らした種類の名前だけをログに残す
    return refuse(deps, "query_failed", { ...asked, error: shaped(ERROR, error instanceof Error ? error.name : undefined) });
  }
}

function refuse(deps: DiagnosisDeps, refused: Refusal, asked: object = {}, more: object = {}): object {
  deps.log({ ...asked, refused });
  return { refused, ...more };
}

function readRequest(event: unknown, now: number): Request | null {
  const { success, data } = diagnosisRequest.safeParse(event);
  if (!success) return null;
  if (data.kind === "storage") return data;
  const range = { from: Date.parse(data.from), to: Date.parse(data.to) };
  const allowed = range.from < range.to && range.to - range.from <= MAX_RANGE_MS && range.from >= now - MAX_AGE_MS;
  return allowed ? { kind: data.kind, range } : null;
}

// --- 値の形

type Shape = (value: string) => boolean;
const OTHER = "other";

const NAME: Shape = (value) => /^[a-z_.]+$/.test(value);
// 例外の名前のうち、Error か Exception で終わらないもの。集計に other が増えたら足す
const ERROR_NAMES: readonly string[] = [
  "AccessDenied",
  "NoSuchBucket",
  "NoSuchKey",
  "NotFound",
  "PreconditionFailed",
  "RequestTimeout",
  "ServiceUnavailable",
  "SlowDown",
  "TableNamesMissing",
  "Throttling",
  "unknown",
];
const ERROR: Shape = (value) => /^[A-Za-z0-9]*(Error|Exception)$/.test(value) || ERROR_NAMES.includes(value);
const LEVEL: Shape = (value) => ["info", "warn", "error"].includes(value);
// 設置の名前を除いたロググループの名前。ID の区切り（_）・UUID・アカウント ID を通さない
const GROUP: Shape = (value) => /^(\/aws\/(lambda|codebuild)\/)?[A-Za-z0-9-]+$/.test(value) && !/[0-9a-f]{8}-[0-9a-f]{4}-|\b\d{12}\b/i.test(value);

function shaped(shape: Shape, value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  return shape(value) ? value : OTHER;
}

// @log は <アカウント ID>:<ロググループの名前>
function functionOf(row: QueryRow, { functionGroups, namePrefix }: DiagnosisConfig): string {
  const group = (row["@log"] ?? "").replace(/^\d+:/, "");
  return functionGroups.includes(group) ? group.slice(namePrefix.length) : OTHER;
}

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

// クエリの中の時刻。集計した時刻はエポックのミリ秒で、集計しない時刻は UTC の「日付 時刻」で返る
function timeOf(value: string | undefined): number {
  const ms = Number(value);
  const parsed = Number.isFinite(ms) ? ms : Date.parse(`${String(value).replace(" ", "T")}Z`);
  if (Number.isNaN(parsed)) throw new TypeError("クエリの時刻を読めない");
  return parsed;
}

// --- 集計

/** 時間のまとまりごとに数える集計。by は、まとめる項目 */
function timedQuery(filter: string, by: readonly string[], range: Range): { query: string; slot: string } {
  const slot = range.to - range.from <= FINE_RANGE_MS ? "bin(1m)" : "bin(10m)";
  const query = [
    `filter ${filter}`,
    `stats count(*) as events, min(@timestamp) as first_at, max(@timestamp) as last_at by ${[slot, "@log", ...by].join(", ")}`,
    "sort first_at asc",
    `limit ${QUERY_ROWS}`,
  ].join("\n| ");
  return { query, slot };
}

/** 集計を流し、形を照らした後に同じ値になった行を 1 つにまとめる */
async function readTimed(deps: DiagnosisDeps, range: Range, filter: string, by: readonly string[], valuesOf: (row: QueryRow) => object): Promise<Found> {
  const { query, slot } = timedQuery(filter, by, range);
  const result = await runQuery(deps, deps.config.functionGroups, query, range);
  const merged = new Map<string, { first: number; last: number; values: object; count: number }>();
  for (const row of result.rows) {
    const values = { function: functionOf(row, deps.config), ...valuesOf(row) };
    const [first, last, count] = [timeOf(row["first_at"]), timeOf(row["last_at"]), Number(row["events"])];
    const key = JSON.stringify([row[slot], values]);
    const same = merged.get(key);
    merged.set(key, same === undefined ? { first, last, values, count } : { values, first: Math.min(same.first, first), last: Math.max(same.last, last), count: same.count + count });
  }
  const rows = [...merged.values()].map(({ first, last, values, count }) => ({ first: utc(first), last: utc(last), ...values, count }));
  return { ...cut(rows, result.rows.length), bytesScanned: result.bytesScanned };
}

// 無いロググループを混ぜるとクエリ全体が断られるので、ある分だけに流す（設定で作らない関数がある）
async function runQuery({ source }: DiagnosisDeps, wanted: readonly string[], query: string, { from, to }: Range) {
  const existing = (await source.logGroups()).map(({ name }) => name);
  return await source.query(wanted.filter((name) => existing.includes(name)), query, from, to);
}

function cut<T extends object>(rows: readonly T[], queried: number): { rows: readonly T[]; truncated: boolean } {
  return { rows: rows.slice(0, MAX_ROWS), truncated: rows.length > MAX_ROWS || queried >= QUERY_ROWS };
}

const operationOf = (row: QueryRow): string | null => shaped(NAME, row[F.operation] || row[F.job]);

// 失敗。Lambda が出す時間切れの行は JSON でないので、レベルを持たない。
// 外への呼び出しの行も 5xx の status を持つので、要求の終わりの行は outcome のあることで見分ける
const FAILURE_FILTER = [
  `(ispresent(${F.error}) and ${F.level} in ["warn", "error"])`,
  `(${F.status} >= 500 and ispresent(${F.outcome}))`,
  `(@message like /Task timed out/ and not ispresent(${F.level}))`,
].join(" or ");

function failureOf(row: QueryRow): object {
  const operation = operationOf(row);
  if (!row[F.level]) return { operation, level: "error", error: "Timeout", status: null };
  const error = shaped(ERROR, row[F.cause] || row[F.error]);
  return { operation, level: shaped(LEVEL, row[F.level]), error, status: error === null ? Number(row[F.status]) : null };
}

const CHANGE_FILTER = `(${F.access} = "write" and ${F.operation} != "${DIAGNOSIS_HEARTBEAT_OPERATION}") or ispresent(${F.stateTo})`;

const changeOf = (row: QueryRow): object => ({
  operation: operationOf(row),
  outcome: shaped(NAME, row[F.outcome]),
  state_from: shaped(NAME, row[F.stateFrom]),
  state_to: shaped(NAME, row[F.stateTo]),
});

// docs/nd-factory/detail/cost.md の「読み取りの量の見張り」のクエリと同じ集計
const READS_QUERY = [
  `filter ispresent(${F.readUnits})`,
  `stats sum(${F.readUnits}) as total, count(*) as requests by ${F.operation}, ${F.reading}`,
  "sort total desc",
  `limit ${QUERY_ROWS}`,
].join("\n| ");

type ReadSum = { units: number; requests: number };
const shownSum = ({ units, requests }: ReadSum) => ({ read_units: units, per_request: units / requests, requests });

// 読み方を残す操作（local_sessions.list）には、読み方ごとの内訳を添える。ハンドラーに届く前に断った要求と、印を足す前のログは読み方が null の行に入り、内訳の合計は操作の全体と一致する
async function readReads(deps: DiagnosisDeps, range: Range): Promise<Found> {
  const result = await runQuery(deps, deps.config.requestGroups, READS_QUERY, range);
  const merged = new Map<string | null, { readonly sum: ReadSum; readonly readings: Map<string | null, ReadSum> }>();
  const all: ReadSum = { units: 0, requests: 0 };
  for (const row of result.rows) {
    const [operation, reading] = [operationOf(row), shaped(NAME, row[F.reading])];
    const { sum, readings } = merged.get(operation) ?? { sum: { units: 0, requests: 0 }, readings: new Map<string | null, ReadSum>() };
    merged.set(operation, { sum, readings });
    const part = readings.get(reading) ?? { units: 0, requests: 0 };
    readings.set(reading, part);
    for (const into of [part, sum, all]) {
      into.units += Number(row["total"]);
      into.requests += Number(row["requests"]);
    }
  }
  // 操作の合計は読み方で分けた行を足した値なので、大きい順に並べ直す
  const rows = [...merged]
    .sort(([, a], [, b]) => b.sum.units - a.sum.units)
    .map(([operation, { sum, readings }]) => ({ operation, ...shownSum(sum), ...(readings.size === 1 && readings.has(null) ? {} : { readings: [...readings].map(([reading, part]) => ({ reading, ...shownSum(part) })) }) }));
  return { ...cut(rows, result.rows.length), bytesScanned: result.bytesScanned, more: { total: { read_units: all.units, requests: all.requests } } };
}

const WRITES_QUERY = [
  `filter ispresent(${F.writeUnits})`,
  `stats sum(${F.writeUnits}) as total, count(*) as requests, ${SERVED_TABLE_PURPOSES.map((table) => `sum(${F.writeTables}.${table}) as ${table}_units`).join(", ")} by ${F.operation}`,
  "sort total desc",
  `limit ${QUERY_ROWS}`,
].join("\n| ");

type WriteSum = { units: number; requests: number; readonly tables: Map<string, number> };
const shownWrites = ({ units, requests, tables }: WriteSum) => ({ write_units: units, requests, tables: Object.fromEntries([...tables].sort(([, a], [, b]) => b - a)) });

// 操作ごとの書き込み単位と、そのテーブルごとの内訳。要求の終わりのログを出さない関数（定期ジョブと WebSocket など）の書き込みは入らない
async function readWrites(deps: DiagnosisDeps, range: Range): Promise<Found> {
  const result = await runQuery(deps, deps.config.requestGroups, WRITES_QUERY, range);
  const merged = new Map<string | null, WriteSum>();
  const all: WriteSum = { units: 0, requests: 0, tables: new Map() };
  for (const row of result.rows) {
    const operation = operationOf(row);
    const sum = merged.get(operation) ?? { units: 0, requests: 0, tables: new Map<string, number>() };
    merged.set(operation, sum);
    const written = SERVED_TABLE_PURPOSES.map((table) => [table, Number(row[`${table}_units`] ?? 0)] as const).filter(([, units]) => units > 0);
    for (const into of [sum, all]) {
      into.units += Number(row["total"]);
      into.requests += Number(row["requests"]);
      for (const [table, units] of written) into.tables.set(table, (into.tables.get(table) ?? 0) + units);
    }
  }
  const rows = [...merged].sort(([, a], [, b]) => b.units - a.units).map(([operation, sum]) => ({ operation, per_request: sum.units / sum.requests, ...shownWrites(sum) }));
  return { ...cut(rows, result.rows.length), bytesScanned: result.bytesScanned, more: { total: shownWrites(all) } };
}

const READERS: Record<Extract<Request, { range: Range }>["kind"], (deps: DiagnosisDeps, range: Range) => Promise<Found>> = {
  failures: (deps, range) => readTimed(deps, range, FAILURE_FILTER, [F.operation, F.job, F.level, F.error, F.cause, F.status], failureOf),
  changes: (deps, range) => readTimed(deps, range, CHANGE_FILTER, [F.operation, F.job, F.outcome, F.stateFrom, F.stateTo], changeOf),
  reads: readReads,
  writes: readWrites,
};

async function readStorage({ source, config }: DiagnosisDeps, now: number): Promise<Found> {
  const [groups, bucket] = await Promise.all([source.logGroups(), source.webBucket()]);
  const bucketMetric = (name: string, StorageType: string): DailyMetric => ({ namespace: "AWS/S3", name, dimensions: { BucketName: bucket, StorageType }, stat: "Average" });
  const metrics: DailyMetric[] = [
    bucketMetric("BucketSizeBytes", "StandardStorage"),
    bucketMetric("NumberOfObjects", "AllStorageTypes"),
    ...groups.map(({ name }): DailyMetric => ({ namespace: "AWS/Logs", name: "IncomingBytes", dimensions: { LogGroupName: name }, stat: "Sum" })),
  ];
  // 済んだ 7 日（UTC）
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const [bytes = [], objects = [], ...written] = await source.daily(metrics, new Date(today - WRITTEN_DAYS * DAY_MS), new Date(today));
  const latest = (days: typeof bytes) => (days[0] === undefined ? null : { value: days[0].value, measured_on: utc(days[0].at.getTime()).slice(0, 10) });
  const rows = groups.map(({ name, retentionDays, storedBytes }, i) => ({
    log_group: shaped(GROUP, withoutInstallation(name, config.groupPrefixes)),
    retention_days: retentionDays,
    stored_bytes: storedBytes,
    bytes_per_day: Math.round((written[i] ?? []).reduce((sum, { value }) => sum + value, 0) / WRITTEN_DAYS),
  }));
  return { ...cut(rows, 0), bytesScanned: 0, more: { web_bucket: { bytes: latest(bytes), objects: latest(objects) } } };
}

// 名前の頭から設置の名前だけを除く。/aws/lambda/<設置の名前>-api-fn は /aws/lambda/api-fn になる
function withoutInstallation(name: string, prefixes: readonly string[]): string {
  const prefix = prefixes.find((p) => name.startsWith(p)) ?? "";
  return prefix.slice(0, prefix.lastIndexOf("/") + 1) + name.slice(prefix.length);
}
