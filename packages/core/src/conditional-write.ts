import { RETRY_POLICIES } from "@nd-factory/contracts/data";
import type { MachineNumber, SessionNumber } from "@nd-factory/contracts/rows/local/change-marks";
import { rowReplaceOf, writeRow, type RowCodec, type Stored, type StoredIdentity } from "@nd-factory/contracts/row-codec";
import pRetry from "p-retry";
import { v4 } from "uuid";
import type { Db, Row, RowKey, TableName } from "./db.ts";
import { errorNameOf, type Logger } from "./log.ts";
import { classifyFailure, isRetryableCancellation } from "./retry.ts";
import { logStateChanges, type StateChange } from "./state-changes.ts";

// 条件つきの書き込み。条件と更新は構造の値（Condition・Update）で組み、DynamoDB の式の文字列へはこのモジュールの
// expressionsOf だけが書き出す（条件式の組み立てを部品の外に置かない。受け入れ条件 2）。
// 確定は writeAtomically が 1 つのトランザクションで行い、一時の失敗による取り消し（衝突と書き込みの呼びすぎ。SDK が繰り返さない）だけを p-retry で繰り返す（決定 13・17）

// DynamoDB の 1 つのトランザクションの件の上限（TransactWriteItems の仕様の値。AWS の DynamoDB の API の文書の TransactItems の上限）
export const TRANSACT_MAX_ITEMS = 100;

// 外れたときの扱い。呼び手が要素の 409 version_mismatch・state_mismatch か、前の 1 件の結果にする。
// rebuild は、サーバーが読んだ行から作る書き換え（月の使った量の加算・利用者の行の login_count の足し引き）が外れたとき、
// dispatch がハンドラーを呼び直して組み直す扱い。writeAtomically は訳さずに外れた件と一緒に返す（docs/nd-factory/detail/core.md の行の書き手の決定 6）
export type ConflictRule = "version_mismatch" | "state_mismatch" | "return_existing" | "rebuild" | "fail";

// 比べる値の列の道。入れ子の地図の中は . で区切る（列の名前は英小文字と _ だけで . を持たない）。
// 例外は、変化の印の行がセッションごとに持つ最上位の列（s#<コンテナの ID>）だけで、ID が . を持てるので区切らない
export type ColumnPath = string;

/** 道を列の名前に分ける */
export const columnsOf = (path: ColumnPath): readonly string[] => (path.startsWith("s#") ? [path] : path.split("."));

export type Condition =
  | { readonly kind: "exists"; readonly path: ColumnPath }
  | { readonly kind: "not_exists"; readonly path: ColumnPath }
  | { readonly kind: "cmp"; readonly path: ColumnPath; readonly op: "=" | "<>" | "<" | "<=" | ">" | ">="; readonly value: unknown }
  | { readonly kind: "and"; readonly of: readonly Condition[] }
  | { readonly kind: "or"; readonly of: readonly Condition[] };

export type UpdateAction =
  // ifAbsent があれば、列が無いときだけ書く（if_not_exists）
  | { readonly kind: "set"; readonly path: ColumnPath; readonly value: unknown; readonly ifAbsent?: true }
  // path = path + by。from があれば列が無いとき from から足す（if_not_exists）。base があれば、path でなく base の列の値に足して path に書く
  | { readonly kind: "increment"; readonly path: ColumnPath; readonly by: number; readonly from?: number; readonly base?: ColumnPath }
  | { readonly kind: "remove"; readonly path: ColumnPath };

export type Update = readonly UpdateAction[];

/** 変化の印で進める番号（change-marks.ts）。machine は PC の印、session は container_id のセッションの印、conversation は PC の印が持つそのセッションの会話の番号 */
export type MarkChange = {
  readonly machine_id: string;
  readonly machine?: readonly MachineNumber[];
  readonly container_id?: string;
  readonly session?: readonly SessionNumber[];
  // stop は、止まったセッションの会話の番号の列を外す
  readonly conversation?: "advance" | "stop";
  // PC の印に書く、最も早い捌く期限。残りが無ければ null。省けば変えない
  readonly next_triage_due_at?: string | null;
  // PC の印から、ハートビートの短い道の控えを消す
  readonly forgets_beat?: true;
};

export type TransactItem = {
  readonly table: TableName;
  readonly op: "put" | "update" | "delete" | "check";
  readonly key: RowKey;
  // put の行
  readonly item?: Row;
  // update の更新
  readonly update?: Update;
  readonly condition: Condition;
  readonly onConflict: ConflictRule;
  // この件でセッションの状態が変わるときの、前と後。表には書かず、確定した後のログだけに使う
  readonly stateChange?: StateChange;
  // この件で進める変化の印の番号。省けば、行の種類の表（change-marks.ts の MARK_RULES）が決める。空なら進めない。指定は、どの表の行でも効く
  readonly marks?: readonly MarkChange[];
};

export type WriteOutcome = { readonly ok: true } | { readonly ok: false; readonly failed: readonly { readonly index: number; readonly onConflict: ConflictRule }[] };

// 書き手の誤り（設計の誤りで、テストが先に落とす）
export class WriteSpecError extends Error {
  override name = "WriteSpecError";
}

// 記録の表（追記だけ、I9）の行を書き換える・消す書き込み。API の役割も記録の表の更新と削除の権限を持たない
export class AuditAppendOnlyError extends Error {
  override name = "AuditAppendOnlyError";
}

// 再試行の後も表に届かない（分類が rejected でない失敗。retryable と、断ったと言い切れない unknown など）。呼び手は要求全体の 503（記録の行を含むなら audit_unavailable、含まなければ unavailable）にする。
// unknown は届かないのか断ったのか分からず、再実行しても通らないことがある（audit_unavailable の判別を残すための代償）。
// 表が断った失敗と変換の失敗（分類が rejected。ValidationException・SerializationException・取り消しの理由の ValidationError・WriteConversionError など、再実行しても通らない）はこれに包まず、元の例外のまま投げる
export class WriteUnavailableError extends Error {
  override name = "WriteUnavailableError";
  readonly includesAudit: boolean;
  constructor(message: string, options: { cause: unknown; includesAudit: boolean }) {
    super(message, { cause: options.cause });
    this.includesAudit = options.includesAudit;
  }
}

// 書く値を DynamoDB の形へ変換できず、表へ送らなかった（扱えない大きさの数など）。同じ中身では何度送っても通らない。値が混ざりうる元の例外の文は cause にだけ持つ
export class WriteConversionError extends Error {
  override name = "WriteConversionError";
}

// 構造の値の組み立て

export const cond = {
  exists: (path: ColumnPath): Condition => ({ kind: "exists", path }),
  notExists: (path: ColumnPath): Condition => ({ kind: "not_exists", path }),
  eq: (path: ColumnPath, value: unknown): Condition => ({ kind: "cmp", path, op: "=", value }),
  ne: (path: ColumnPath, value: unknown): Condition => ({ kind: "cmp", path, op: "<>", value }),
  lt: (path: ColumnPath, value: unknown): Condition => ({ kind: "cmp", path, op: "<", value }),
  le: (path: ColumnPath, value: unknown): Condition => ({ kind: "cmp", path, op: "<=", value }),
  gt: (path: ColumnPath, value: unknown): Condition => ({ kind: "cmp", path, op: ">", value }),
  ge: (path: ColumnPath, value: unknown): Condition => ({ kind: "cmp", path, op: ">=", value }),
  and: (...of: Condition[]): Condition => ({ kind: "and", of }),
  or: (...of: Condition[]): Condition => ({ kind: "or", of }),
};

// 記録の表を除く行の世代（incarnation）を持つ表。記録の表の行は追記だけで表の移しも書き直さないため持たない（決定 8・9）
function hasIncarnation(table: TableName): boolean {
  return table !== "audit";
}

function checkSchemaVersion(what: string, item: Row): void {
  if (typeof item.pk !== "string" || item.pk.length === 0) throw new WriteSpecError(`${what}: pk は空でない文字列`);
  if (!Number.isInteger(item.schema_version) || item.schema_version < 1) throw new WriteSpecError(`${what}: schema_version は 1 以上の整数`);
}

function keyOfItem(item: Row): RowKey {
  return { pk: item.pk, sk: item.sk ?? null };
}

// 行が無いときだけ足す。記録の表を除くどの表でも（version の有無によらず）新しい incarnation（UUID v4）を足した行を書き、戻り値の item に載せる。
// 書き手は作った行の incarnation をそこから読む。渡した行の incarnation（rowToCreate の仮の値）は新しい値で置き換える（決定 8）
export function putIfAbsent(spec: { table: TableName; item: Row; onConflict: ConflictRule }): TransactItem {
  checkSchemaVersion("putIfAbsent", spec.item);
  const item: Row = hasIncarnation(spec.table) ? { ...spec.item, incarnation: v4() } : spec.item;
  return {
    table: spec.table,
    op: "put",
    key: keyOfItem(item),
    item,
    condition: cond.notExists("pk"),
    onConflict: spec.onConflict,
  };
}

// putIfAbsent へ渡す新しい行を、行の版の書き手（writeRow）で作る。schema_version は writeRow が書き手の版にする。
// 行の形は incarnation を必須にしているため仮の値を入れて照らし、putIfAbsent がそれを新しい UUID v4 で置き換える（仮の値は表に書かれない）
const INCARNATION_PLACEHOLDER = "00000000-0000-4000-8000-000000000000";

export function rowToCreate<L extends { readonly incarnation: string; readonly schema_version: number }>(codec: RowCodec<L>, row: Omit<L, "incarnation" | "schema_version">): Row {
  const written = writeRow(codec, { ...row, schema_version: codec.latest.version, incarnation: INCARNATION_PLACEHOLDER } as unknown as L);
  return written as Row;
}

// 読んだ行に保存してあった version と incarnation。readRow の stored の値（列が無ければ absent）
export type StoredVersion = { readonly version: Stored; readonly incarnation: Stored };

function storedCondition(column: "schema_version" | "version" | "incarnation", stored: Stored): Condition {
  return stored.kind === "absent" ? cond.notExists(column) : cond.eq(column, stored.value);
}

// expect は保存してあった値そのもの（決定 3・8）。repair が形を外れた version や incarnation（文字列の version・0 など）を直した行でも、
// 条件は修復の前の値で組み、書く値（version と incarnation の引数）だけを読み手の見る形で照らす。そのため値の形は照らさず、
// 条件に載せられない値（undefined）だけを拒む（readRow の stored は undefined を absent にするため、届くのは呼び手の誤り）
function checkExpect(what: string, expect: StoredVersion | StoredIdentity): void {
  for (const [column, stored] of Object.entries(expect) as [string, Stored][]) {
    if (stored.kind === "value" && stored.value === undefined) throw new WriteSpecError(`${what}: expect の ${column} の value は undefined にしない（列が無ければ absent）`);
  }
}

// 行があり、保存してあった version と incarnation が読んだときと同じこと（と extra）。attribute_exists(pk) は expect によらず必ず入れる
// （version と incarnation の両方を補った行では 2 つの条件がどちらも attribute_not_exists になり、読んだ後に行が消えても通ってしまうため）
function versionCondition(expect: StoredVersion, extra: Condition | undefined): Condition {
  const of = [cond.exists("pk"), storedCondition("version", expect.version), storedCondition("incarnation", expect.incarnation)];
  return cond.and(...(extra === undefined ? of : [...of, extra]));
}

// 読んだ行の置き換え（決定 1・8）。item は rowReplaceOf の戻り値（version と incarnation を持たない行全体）。
// 保存してあった version と incarnation（expect。readRow の stored）のときだけ行を item で置き換え、version を読み手の見る形の値から 1 上げ、
// incarnation を読み手の見る形の値にする。行に item に無い列があれば置き換えで消える。記録の表は拒む（追記だけ、I9）
export function replaceIfVersion(spec: {
  table: TableName;
  item: Row;
  version: number;
  incarnation: string;
  expect: StoredVersion;
  extra?: Condition;
  onConflict: ConflictRule;
}): TransactItem {
  checkSchemaVersion("replaceIfVersion", spec.item);
  for (const column of ["version", "incarnation"]) {
    if (Object.hasOwn(spec.item, column)) throw new WriteSpecError(`replaceIfVersion: item に ${column} を含めない（rowReplaceOf の戻り値を渡す）`);
  }
  if (!Number.isInteger(spec.version) || spec.version < 1) throw new WriteSpecError("replaceIfVersion: version は 1 以上の整数");
  if (typeof spec.incarnation !== "string" || spec.incarnation.length === 0) throw new WriteSpecError("replaceIfVersion: incarnation は空でない文字列");
  checkExpect("replaceIfVersion", spec.expect);
  const item: Row = { ...spec.item, version: spec.version + 1, incarnation: spec.incarnation };
  const out: TransactItem = { table: spec.table, op: "put", key: keyOfItem(item), item, condition: versionCondition(spec.expect, spec.extra), onConflict: spec.onConflict };
  checkAuditAppendOnly([out]);
  return out;
}

// 強い整合で読んだ行（readRow の結果）。row は読み手の見る形、raw は保存してあった行、stored は保存してあった version と incarnation
export type ReadForReplace<L> = { readonly row: L; readonly raw: Readonly<Record<string, unknown>>; readonly stored: StoredVersion };

// 読んだ行を next で置き換える（replaceIfVersion の組み立ての共有）。書く行は rowReplaceOf(codec, read.raw, next)、
// version と incarnation は読み手の見る形（read.row）の値、条件は保存してあった値（read.stored）と extra
export function replaceRead<L extends { readonly version: number; readonly incarnation: string }>(spec: {
  table: TableName;
  codec: RowCodec<L>;
  read: ReadForReplace<L>;
  next: L;
  extra?: Condition;
  onConflict: ConflictRule;
}): TransactItem {
  const { read } = spec;
  return replaceIfVersion({
    table: spec.table,
    item: rowReplaceOf(spec.codec, read.raw, spec.next) as Row,
    version: read.row.version,
    incarnation: read.row.incarnation,
    expect: { version: read.stored.version, incarnation: read.stored.incarnation },
    ...(spec.extra === undefined ? {} : { extra: spec.extra }),
    onConflict: spec.onConflict,
  });
}

// 保存してあった version と incarnation（readRow の stored）のときだけ行を消す。条件は replaceIfVersion と同じ（と extra）。
// 消えていた行では外れる（書き手は既に無い行を自分が消したと取り違えない）。記録の表は拒む
export function deleteIfVersion(spec: { table: TableName; key: RowKey; expect: StoredVersion; extra?: Condition; onConflict: ConflictRule }): TransactItem {
  checkExpect("deleteIfVersion", spec.expect);
  const out: TransactItem = { table: spec.table, op: "delete", key: spec.key, condition: versionCondition(spec.expect, spec.extra), onConflict: spec.onConflict };
  checkAuditAppendOnly([out]);
  return out;
}

// 書かない照らし（check）。行があり、保存してあった version と incarnation（readRow の stored）のままであること（と extra）。
// 条件は replaceIfVersion・deleteIfVersion と同じ。消えていた行では外れる
export function checkIfVersion(spec: { table: TableName; key: RowKey; expect: StoredVersion; extra?: Condition; onConflict: ConflictRule }): TransactItem {
  checkExpect("checkIfVersion", spec.expect);
  return { table: spec.table, op: "check", key: spec.key, condition: versionCondition(spec.expect, spec.extra), onConflict: spec.onConflict };
}

// 表の移しの置き換え（docs/nd-factory/detail/database.md の「行の版を上げる」）。item は書く行全体（rowReplaceOf の戻り値に、行の種類が持てば
// 読み手の見る形の version と incarnation を足したもの）。expect は読んだ行に保存してあった schema_version・version・incarnation の値そのもの
// （列が無ければ absent、形を外れた値もそのまま）。保存の値から行が変わっていないときだけ置き換え、version を上げない
// （読み手の見る中身を変えない書き換えのため、並んで読んだ書き手の replaceIfVersion を外さない）。行が消えていれば外れ、作り直さない。記録の表は拒む
export function replaceIfUnchanged(spec: { table: TableName; item: Row; expect: StoredIdentity; onConflict: ConflictRule }): TransactItem {
  checkSchemaVersion("replaceIfUnchanged", spec.item);
  checkExpect("replaceIfUnchanged", spec.expect);
  const of = [cond.exists("pk"), storedCondition("schema_version", spec.expect.schema_version), storedCondition("version", spec.expect.version), storedCondition("incarnation", spec.expect.incarnation)];
  // 読み手の見る中身が変わらないので、変化の印を進めない
  const out: TransactItem = { table: spec.table, op: "put", key: keyOfItem(spec.item), item: spec.item, condition: cond.and(...of), onConflict: spec.onConflict, marks: [] };
  checkAuditAppendOnly([out]);
  return out;
}

// 式の書き出し。プレースホルダは 1 件の中で通し番号にし、条件と更新で重ならない

export type Expressions = {
  readonly ConditionExpression: string;
  readonly UpdateExpression?: string;
  readonly ExpressionAttributeNames: Record<string, string>;
  readonly ExpressionAttributeValues?: Record<string, unknown>;
};

class Placeholders {
  readonly names: Record<string, string> = {};
  readonly values: Record<string, unknown> = {};
  private readonly byName = new Map<string, string>();
  private valueCount = 0;

  path(path: ColumnPath): string {
    return columnsOf(path)
      .map((segment) => {
        if (!/^(?:[a-z][a-z0-9_]*|s#[a-z0-9][a-z0-9_.-]*)$/.test(segment)) throw new WriteSpecError(`列の名前の形が違う: ${segment}`);
        let placeholder = this.byName.get(segment);
        if (placeholder === undefined) {
          placeholder = `#n${this.byName.size}`;
          this.byName.set(segment, placeholder);
          this.names[placeholder] = segment;
        }
        return placeholder;
      })
      .join(".");
  }

  value(value: unknown): string {
    const placeholder = `:v${this.valueCount}`;
    this.valueCount += 1;
    this.values[placeholder] = value;
    return placeholder;
  }
}

function conditionText(c: Condition, ph: Placeholders): string {
  switch (c.kind) {
    case "exists":
      return `attribute_exists(${ph.path(c.path)})`;
    case "not_exists":
      return `attribute_not_exists(${ph.path(c.path)})`;
    case "cmp":
      return `${ph.path(c.path)} ${c.op} ${ph.value(c.value)}`;
    case "and":
    case "or": {
      if (c.of.length === 0) throw new WriteSpecError(`${c.kind} の条件が空`);
      const parts = c.of.map((part) => conditionText(part, ph));
      return parts.length === 1 ? (parts[0] ?? "") : `(${parts.join(c.kind === "and" ? " AND " : " OR ")})`;
    }
  }
}

function updateText(update: Update, ph: Placeholders): string {
  const sets: string[] = [];
  const removes: string[] = [];
  for (const action of update) {
    if (action.kind === "set") {
      const path = ph.path(action.path);
      const value = ph.value(action.value);
      sets.push(`${path} = ${action.ifAbsent === true ? `if_not_exists(${path}, ${value})` : value}`);
    } else if (action.kind === "increment") {
      const path = ph.path(action.path);
      const counted = action.base === undefined ? path : ph.path(action.base);
      const base = action.from === undefined ? counted : `if_not_exists(${counted}, ${ph.value(action.from)})`;
      sets.push(`${path} = ${base} + ${ph.value(action.by)}`);
    } else removes.push(ph.path(action.path));
  }
  if (sets.length === 0 && removes.length === 0) throw new WriteSpecError("更新が空");
  const clauses: string[] = [];
  if (sets.length > 0) clauses.push(`SET ${sets.join(", ")}`);
  if (removes.length > 0) clauses.push(`REMOVE ${removes.join(", ")}`);
  return clauses.join(" ");
}

// 更新を渡せば UpdateExpression を必ず返す（空の更新は WriteSpecError を投げる）
export function expressionsOf(condition: Condition, update: Update): Expressions & { readonly UpdateExpression: string };
export function expressionsOf(condition: Condition, update?: Update): Expressions;
export function expressionsOf(condition: Condition, update?: Update): Expressions {
  const ph = new Placeholders();
  const ConditionExpression = conditionText(condition, ph);
  const UpdateExpression = update === undefined ? undefined : updateText(update, ph);
  // 値の無い式に空の ExpressionAttributeValues を渡すと DynamoDB が拒む
  const hasValues = Object.keys(ph.values).length > 0;
  return {
    ConditionExpression,
    ...(UpdateExpression === undefined ? {} : { UpdateExpression }),
    ExpressionAttributeNames: ph.names,
    ...(hasValues ? { ExpressionAttributeValues: ph.values } : {}),
  };
}

// 確定

// 件ごとの外れた理由。1 行の書き込みの条件の外れは、1 件の取り消しと同じに読む
function cancellationCodes(error: unknown): readonly (string | undefined)[] | null {
  if (error === null || typeof error !== "object") return null;
  const e = error as { name?: unknown; CancellationReasons?: unknown };
  if (e.name === "ConditionalCheckFailedException") return ["ConditionalCheckFailed"];
  if (e.name !== "TransactionCanceledException" || !Array.isArray(e.CancellationReasons)) return null;
  return e.CancellationReasons.map((r: unknown) => {
    const code = r !== null && typeof r === "object" ? (r as { Code?: unknown }).Code : undefined;
    return typeof code === "string" ? code : undefined;
  });
}

function rowId(item: TransactItem): string {
  return `${item.table}\u0000${item.key.pk}\u0000${item.key.sk ?? ""}`;
}

function isAppendOnlyPut(item: TransactItem): boolean {
  return item.op === "put" && item.condition.kind === "not_exists" && item.condition.path === "pk";
}

// 記録の表は無いときだけ足す。書き換え・消し・上書きを組んだら確定しない（I9）。
// 確定の前の照らしと、送る境の Db.transactWrite・Db.writeOne（createDb）の両方が呼ぶ。既にある鍵への Put は更新と削除の権限が無くても
// Put の権限で上書きできるため、権限だけに頼らず送る前に止める
export function checkAuditAppendOnly(items: readonly TransactItem[]): void {
  for (const item of items) {
    if (item.table === "audit" && !isAppendOnlyPut(item)) throw new AuditAppendOnlyError(`記録の表へ ${item.op} を書かない（追記だけ）`);
  }
}

function checkItems(items: readonly TransactItem[]): void {
  if (items.length === 0) throw new WriteSpecError("書き込みが 0 件");
  if (items.length > TRANSACT_MAX_ITEMS) throw new WriteSpecError(`書き込みが ${TRANSACT_MAX_ITEMS} 件を越える: ${items.length}`);
  const seen = new Set<string>();
  for (const item of items) {
    const id = rowId(item);
    if (seen.has(id)) throw new WriteSpecError(`同じ行を 2 回指す（表 ${item.table}）`);
    seen.add(id);
  }
  checkAuditAppendOnly(items);
}

function tablesOf(items: readonly TransactItem[]): string[] {
  return [...new Set(items.map((item) => item.table))];
}

/** 1 回のトランザクションに入れる件と、その持ち手 */
export type OwnedItem<Owner> = { readonly item: TransactItem; readonly owner: Owner };

const sameRow = (a: TransactItem, b: TransactItem): boolean => a.table === b.table && a.key.pk === b.key.pk && a.key.sk === b.key.sk;

// 同じ行を指す件は 2 回指せないため 1 件にまとめる。書かない照らし（check）は、同じ行の照らしか書き込みの条件へ AND で足す
// （要求元の照らしと同じ行を指す logins.delete の書き込み・全部か無かで要素ごとに同じプロジェクトの行を照らす repositories.add）。
// まとめた件が外れたら、その件のすべての持ち手が外れたとする。書き込みどうしが同じ行を指すのは組み方の誤りで、writeAtomically が断つ
export function mergeByRow<Owner>(entries: readonly OwnedItem<Owner>[]): { items: TransactItem[]; slots: Owner[][] } {
  const items: TransactItem[] = [];
  const slots: Owner[][] = [];
  for (const { item, owner } of entries) {
    const at = items.findIndex((existing) => sameRow(existing, item) && (existing.op === "check" || item.op === "check"));
    const existing = at < 0 ? undefined : items[at];
    if (existing === undefined) {
      items.push(item);
      slots.push([owner]);
      continue;
    }
    const base = existing.op === "check" ? item : existing;
    items[at] = { ...base, condition: cond.and(base.condition, base === item ? existing.condition : item.condition) };
    slots[at]?.push(owner);
  }
  return { items, slots };
}

const TRANSACTION_POLICY = RETRY_POLICIES["dynamodb-transaction"];

/** 2 行以上を、全部か無しかで書く */
export const writeAtomically = (db: Db, items: readonly TransactItem[], log?: Logger): Promise<WriteOutcome> => settle(items, () => db.transactWrite(items), log);

/** 1 行だけを書く。条件の外れ・繰り返し・失敗の扱いは writeAtomically と同じで、費用は半分になる。ほかの行や操作の記録と一緒に確定する書き込みには使わない */
export const writeOne = (db: Db, item: TransactItem, log?: Logger): Promise<WriteOutcome> => settle([item], () => db.writeOne(item), log);

async function settle(items: readonly TransactItem[], send: () => Promise<void>, log: Logger | undefined): Promise<WriteOutcome> {
  checkItems(items);
  // ログは表の名前・件の数・結果・外れた件の扱いだけ（行の値を出さない）
  const summary = { tables: tablesOf(items), count: items.length };
  const attempt = async (): Promise<WriteOutcome> => {
    try {
      await send();
      return { ok: true };
    } catch (error) {
      // 断った取り消しの理由（ValidationError・ItemCollectionSizeLimitExceeded）が別の件に並ぶときは、条件の外れより先に元の例外のまま投げる。
      // 断った件は直すまで通らず、条件の外れとして返すと呼び手が 409 や前の 1 件の結果にしてしまう
      if (classifyFailure(error) === "rejected") throw error;
      const codes = cancellationCodes(error);
      // 条件の外れは繰り返さず、件の番号と扱いへ訳す。ほかの失敗は投げる（一時の失敗による取り消しだけ p-retry が繰り返す）
      if (codes !== null && codes.includes("ConditionalCheckFailed")) {
        const failed = items.flatMap((item, index) => (codes[index] === "ConditionalCheckFailed" ? [{ index, onConflict: item.onConflict }] : []));
        return { ok: false, failed };
      }
      throw error;
    }
  };
  try {
    const outcome = await pRetry(attempt, {
      retries: TRANSACTION_POLICY.retries,
      minTimeout: TRANSACTION_POLICY.min_ms,
      maxTimeout: TRANSACTION_POLICY.max_ms,
      shouldRetry: ({ error }) => isRetryableCancellation(error),
      onFailedAttempt: ({ error, attemptNumber, retriesLeft }) => {
        if (isRetryableCancellation(error) && retriesLeft > 0) {
          log?.warn("トランザクションの取り消しを繰り返す", { ...summary, policy: "dynamodb-transaction", attempt: attemptNumber, class: "retryable" });
        }
      },
    });
    // 確定したときは、要求の終わりの行と重なるので出さない（docs/nd-factory/detail/cost.md の「ログの量」）
    if (outcome.ok) logStateChanges(items);
    else log?.info("書き込みの条件が外れた", { ...summary, result: "conflict", failed: outcome.failed.map((f) => f.onConflict) });
    return outcome;
  } catch (error) {
    const name = errorNameOf(error);
    const cls = classifyFailure(error);
    if (cls === "rejected") {
      // 届かないのでなく、表が断ったか送る前に変換できなかった。再実行しても通らないため「届かない」と言わず、元の例外のまま投げる
      log?.error(error instanceof WriteConversionError ? "書き込む値を変換できない" : "書き込みを表が断った", { ...summary, result: "rejected", class: cls, error: name });
      throw error;
    }
    // retryable と、断ったと言い切れない失敗（unknown など）は届かないとして包む。記録の行を含む書き込みの audit_unavailable の判別を失わない
    const includesAudit = items.some((item) => item.table === "audit");
    log?.error("書き込みが表に届かない", { ...summary, result: "unavailable", class: cls, error: name });
    throw new WriteUnavailableError(`書き込みを確定できない（${name}）`, { cause: error, includesAudit });
  }
}
