import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import { IDEMPOTENCY_TTL_SECONDS, type OperationDef, withoutOnceOnly } from "@nd-factory/contracts/operation";
import { readRow, rowReplaceOf, writeRow } from "@nd-factory/contracts/row-codec";
import { idempotencyCodec, idempotencyKey, type IdempotencyRow } from "@nd-factory/contracts/rows/idempotency";
import type { Clock } from "./clock.ts";
import { checkIfVersion, deleteIfVersion, putIfAbsent, replaceIfVersion, rowToCreate, writeAtomically, type TransactItem } from "./conditional-write.ts";
import type { Db, Row, RowKey, StoredRow } from "./db.ts";
import type { Logger } from "./log.ts";

// 冪等の鍵（docs/nd-factory/detail/core.md の「冪等キー」）。主体・操作・鍵の組の 1 回目を借りの行で押さえ、
// 済みの行は状態の書き込みと同じトランザクションで書く（settleIdempotency の 1 件を dispatch が writeAtomically へ入れる）。
// 冪等の鍵の行は version と incarnation を持ち、取り直し・確定・手放しは読んだ（書いた）行の version と incarnation を条件にした
// 行全体の置き換えと消しで書く（docs/nd-factory/detail/core.md の行の書き手の決定 7・8）

// 借りの期限。API の関数の時間切れ（形の正本の API_FUNCTION_TIMING。スタックも同じ値で指定する）の 2 倍（借りた要求が落ちても、この後に取り直せる）
export const IDEMPOTENCY_LEASE_MS = 2 * API_FUNCTION_TIMING.functionTimeoutSeconds * 1000;

// ログインの連携の解除の実行のリースの長さ（docs/nd-factory/detail/signin.md の「ログインを外す」）。
// API の関数のタイムアウト・署名の有効期間・処理の余裕・時計のずれの余裕の和（7 分 10 秒）。前のリースの保持者の Cognito の要求が、
// 引き継いだ実行がリースの期限の後と判定する前に、AWS に届いて処理を終えるか拒まれるための長さ
export const LOGIN_DELETE_LEASE_MS =
  (API_FUNCTION_TIMING.functionTimeoutSeconds + API_FUNCTION_TIMING.signedRequestMaxAgeSeconds + API_FUNCTION_TIMING.processingMarginSeconds + API_FUNCTION_TIMING.clockSkewMarginSeconds) *
  1000;

export type IdempotencyClaimInput = {
  // 主体の利用者など、主体を見分ける値
  readonly principalKey: string;
  readonly operation: string;
  readonly key: string;
  // 要素の正規化した JSON の SHA-256
  readonly fingerprint: string;
  readonly requestId: string;
  // 確定しなかった借りを、借りの期限の後なら中身の違う送り直しでも取り直してよいか。呼び手が決める（dispatch は !op.syncOutbound）。
  // 外へ働きかける操作（Cognito を呼ぶ logins.delete など）の借りは、働きかけ始めたかもしれないため偽にして、中身の違う送り直しを reused にする
  readonly retakeOnChange: boolean;
};

// 要素の結果（成功か失敗の 1 件）
export type ItemResult = { readonly ok: boolean; readonly [field: string]: unknown };

// fresh の leased は書いた借りの行（読み手の見る形）。確定（settleIdempotency）と手放し（releaseIdempotency）はこの行を条件にする
export type IdempotencyClaim =
  | { readonly kind: "fresh"; readonly leased: IdempotencyRow }
  | { readonly kind: "replay"; readonly result: ItemResult }
  | { readonly kind: "in_progress" }
  | { readonly kind: "reused" };

// 冪等の鍵の行を読めない（行の版の読み手が拒んだ）。呼び手は表に届かないときと同じく要求全体の 503 にする
export class IdempotencyRowError extends Error {
  override name = "IdempotencyRowError";
}

export function idempotencyKeyOf(claim: IdempotencyClaimInput): RowKey {
  return { pk: `${claim.principalKey}#${claim.operation}#${claim.key}`, sk: null };
}

function isoAfter(clock: Clock, ms: number): string {
  return new Date(clock.epochMs() + ms).toISOString();
}

function expireAt(clock: Clock): number {
  return Math.floor(clock.epochMs() / 1000) + IDEMPOTENCY_TTL_SECONDS;
}

// 新しい借りの行の列（version と incarnation のほか）
function leasedColumns(claim: IdempotencyClaimInput, clock: Clock) {
  return {
    principal_key: claim.principalKey,
    operation: claim.operation,
    key: claim.key,
    fingerprint: claim.fingerprint,
    state: "leased",
    owner_request_id: claim.requestId,
    lease_until: isoAfter(clock, IDEMPOTENCY_LEASE_MS),
    expire_at: expireAt(clock),
  } as const;
}

// 書く行（putIfAbsent・replaceIfVersion の item）を読み手の見る形にする。書き手の誤りでなければ通る
function rowOf(written: Row | undefined): IdempotencyRow {
  const read = readRow(idempotencyCodec, written);
  if (!read.ok) throw new IdempotencyRowError(`書いた冪等の鍵の行を読めない（${read.reason}）`);
  return read.row;
}

function isPast(iso: string, clock: Clock): boolean {
  return Date.parse(iso) <= clock.epochMs();
}

// 保持期限（24 時間）を過ぎた行。表の期限の消しを待つ間も、無い行と同じに扱う
function isExpired(row: IdempotencyRow, clock: Clock): boolean {
  return row.expire_at * 1000 <= clock.epochMs();
}

function savedResultOf(row: IdempotencyRow): ItemResult {
  return (row.result ?? { ok: false }) as ItemResult;
}

// 表から読んだ行を行の版の読み手に通す。読めなければ投げる
function readStored(raw: StoredRow, operation: string, log: Logger | undefined) {
  const read = readRow(idempotencyCodec, raw);
  if (!read.ok) {
    log?.warn("冪等の鍵の行を読めない", { operation, reason: read.reason });
    throw new IdempotencyRowError(`冪等の鍵の行を読めない（${read.reason}）`);
  }
  return read;
}

export async function claimIdempotency(db: Db, claim: IdempotencyClaimInput, clock: Clock, log?: Logger): Promise<IdempotencyClaim> {
  const decided = (result: IdempotencyClaim): IdempotencyClaim => {
    // 鍵の値と fingerprint は出さない
    log?.info("冪等の鍵を照らした", { operation: claim.operation, result: result.kind });
    return result;
  };
  const key = idempotencyKeyOf(claim);
  const put = putIfAbsent({ table: "idempotency", item: rowToCreate(idempotencyCodec, { ...leasedColumns(claim, clock), version: 1 }), onConflict: "fail" });
  const first = await writeAtomically(db, [put], log);
  if (first.ok) return decided({ kind: "fresh", leased: rowOf(put.item) });

  const raw = await db.get("idempotency", key, true);
  // 条件が外れた後に行が消えた（期限で消えた）。取り直しは 1 回だけのため、呼び手に待たせる
  if (raw === null) return decided({ kind: "in_progress" });
  const read = readStored(raw, claim.operation, log);
  const row = read.row;

  // 新しい借りの行全体を、読んだ行に保存してあった version と incarnation を条件に置き換える。同時に取り直す 2 つのうち 1 つだけが勝つ
  const takeOver = async (): Promise<IdempotencyClaim> => {
    const next: IdempotencyRow = { ...leasedColumns(claim, clock), schema_version: row.schema_version, version: row.version, incarnation: row.incarnation };
    const item = replaceIfVersion({
      table: "idempotency",
      item: rowReplaceOf(idempotencyCodec, raw, next) as Row,
      version: row.version,
      incarnation: row.incarnation,
      expect: { version: read.stored.version, incarnation: read.stored.incarnation },
      onConflict: "fail",
    });
    const taken = await writeAtomically(db, [item], log);
    return taken.ok ? { kind: "fresh", leased: rowOf(item.item) } : { kind: "in_progress" };
  };

  // 24 時間を過ぎて表の期限の消しを待つ行は、無い行と同じに取り直す
  if (isExpired(row, clock)) return decided(await takeOver());
  const same = row.fingerprint === claim.fingerprint;
  // 済みの行は借りの期限によらず、行の期限の 24 時間の間、中身が同じなら replay、違えば reused
  if (row.state === "settled") return decided(same ? { kind: "replay", result: savedResultOf(row) } : { kind: "reused" });
  // 確定しなかった借り。借りの期限の前は、1 回目が処理中かもしれないため、中身が同じなら in_progress、違えば reused
  if (!isPast(row.lease_until, clock)) return decided(same ? { kind: "in_progress" } : { kind: "reused" });
  // 借りの期限の後は、中身が同じなら取り直す。違うときは retakeOnChange が真（外へ働きかけない操作）のときだけ取り直し、偽なら reused
  if (same || claim.retakeOnChange) return decided(await takeOver());
  return decided({ kind: "reused" });
}

// 結果の照会が読む、冪等キーの行の状態。unknown は保存済みの結果が無い（解除したかを答えられない）
export type IdempotencyLookup =
  | { readonly kind: "replay"; readonly result: ItemResult }
  | { readonly kind: "in_progress" }
  | { readonly kind: "reused" }
  | { readonly kind: "unknown" };

// 冪等キーの行を強整合で 1 回読むだけの関数（#158 の決定 2）。リースを取得せず、どの戻り値でも例外でも行を書かない。
// claim.fingerprint は、結果の照会の項目（操作の定義の resultOnlyField）を除いたアイテムのもの。
// 読めない行と表の失敗は投げる（unknown と答えると、結果が残っているのに送り手が送り直しをやめる）
export async function readIdempotency(db: Db, claim: IdempotencyClaimInput, clock: Clock, log?: Logger): Promise<IdempotencyLookup> {
  const decided = (result: IdempotencyLookup): IdempotencyLookup => {
    log?.info("冪等キーの行を読んだ", { operation: claim.operation, result: result.kind });
    return result;
  };
  const raw = await db.get("idempotency", idempotencyKeyOf(claim), true);
  if (raw === null) return decided({ kind: "unknown" });
  const { row } = readStored(raw, claim.operation, log);

  // 判定は claimIdempotency と同じ結果になる（期限、フィンガープリント、状態、リースの期限）。照会は取り直さないため、
  // 中身の違う行は借りの期限によらず reused、確定しなかった借りの期限の後は unknown（retakeOnChange は見ない）
  if (isExpired(row, clock)) return decided({ kind: "unknown" });
  if (row.fingerprint !== claim.fingerprint) return decided({ kind: "reused" });
  if (row.state === "settled") return decided({ kind: "replay", result: savedResultOf(row) });
  return decided({ kind: isPast(row.lease_until, clock) ? "unknown" : "in_progress" });
}

// 借りの行（claimIdempotency が fresh で返した行）を済みにし、要素の結果を足した行全体を、借りの行の version と incarnation を条件に置き換える。
// 取り直されれば version が、手放しや表の期限の後に同じ鍵で借り直されれば incarnation が変わるため、持ち主・状態・指紋の条件はこれに含まれる
export function settleIdempotency(leased: IdempotencyRow, result: ItemResult, op: Pick<OperationDef, "onceOnly">, _clock: Clock): TransactItem {
  const settled: IdempotencyRow = { ...leased, state: "settled", result: withoutOnceOnly(result, op.onceOnly) };
  return replaceIfVersion({
    table: "idempotency",
    item: rowReplaceOf(idempotencyCodec, writeRow(idempotencyCodec, leased), settled) as Row,
    version: leased.version,
    incarnation: leased.incarnation,
    expect: { version: { kind: "value", value: leased.version }, incarnation: { kind: "value", value: leased.incarnation } },
    onConflict: "fail",
  });
}

// 借りの行（claimIdempotency が fresh で返した行）を、ほかの要求に取り直されずにまだ持っているかの照らし
export function checkLeaseHeld(leased: IdempotencyRow): TransactItem {
  return checkIfVersion({
    table: "idempotency",
    key: idempotencyKey(leased),
    expect: { version: { kind: "value", value: leased.version }, incarnation: { kind: "value", value: leased.incarnation } },
    onConflict: "fail",
  });
}

// 全部か無かで確定しなかったときの借りの手放し。借りの行の version と incarnation を条件に消す
// （手放しや表の期限の後に同じ鍵で作り直した借りと、取り直された借り・済みにした行を消さない）
export function releaseIdempotency(leased: IdempotencyRow): TransactItem {
  return deleteIfVersion({
    table: "idempotency",
    key: idempotencyKey(leased),
    expect: { version: { kind: "value", value: leased.version }, incarnation: { kind: "value", value: leased.incarnation } },
    onConflict: "fail",
  });
}
