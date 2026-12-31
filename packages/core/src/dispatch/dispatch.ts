import { keepReplayed, unappliedOnFailure } from "@nd-factory/contracts/all-or-nothing";
import { isPending, missionClosedPath, resultSchemaOf, type OperationDef } from "@nd-factory/contracts/operation";
import type { IdempotencyRow } from "@nd-factory/contracts/rows/idempotency";
import { cognitoSubjectKey, sessionRevocationKey, type CognitoSubjectRow, type SessionRevocationRow } from "@nd-factory/contracts/rows/users";
import { actorOfCreatedUser, auditItem, isAuditKept, type AuditActor, type AuditEntry, type AuditResult } from "../audit.ts";
import { auditWriteOf, flushAudits, recordAudit, type AuditWrite } from "../audit-folds.ts";
import { authenticate, idempotencyPrincipalKey, isFromTab, isSelf, SESSIONS_CREATE, SESSIONS_DELETE, type Principal } from "../auth/authenticate.ts";
import { authorize, type ItemAuthz, type ProjectId } from "../authorize.ts";
import { withMarks } from "../change-marks.ts";
import { AuditAppendOnlyError, cond, TRANSACT_MAX_ITEMS, WriteSpecError, WriteUnavailableError, writeAtomically, writeOne, type ConflictRule, type TransactItem, type WriteOutcome } from "../conditional-write.ts";
import type { RowKey, StoredRow } from "../db.ts";
import { checkLeaseHeld, claimIdempotency, readIdempotency, releaseIdempotency, settleIdempotency, type IdempotencyClaimInput, type ItemResult } from "../idempotency.ts";
import { v4 } from "uuid";
import { newId, type Id } from "../ids.ts";
import { errorNameOf, type Logger } from "../log.ts";
import { meterReads, readingOf, readWarningOf, writtenOf } from "../read-meter.ts";
import { withStateChangeLog } from "../state-changes.ts";
import { bodyFaultOf, problem, replayFingerprintOf } from "./http.ts";
import type { AllowedAuthz, CheckRequester, DispatchDeps, DispatchResult, Handler, HandlerOutput, OperationCall, Problem, RequesterVerdict, WriteConflict } from "./types.ts";

export { decodeHttpBody, readHttpCall, writeHttpResponse } from "./http.ts";
export type * from "./types.ts";

// 操作の振り分け（docs/nd-factory/detail/api.md の「流れ」）。受けた方法 → 認証 → 本文の形 → 人だけ・委任の種類 →
// 要素ごとの 形 → 見えない → 人だけの要素 → 役割 → 冪等の鍵 → ハンドラー → 確定 を、どの受け口でも同じ順で通す。
// 書く要素ごとに、状態の書き込み・要素の記録の行・冪等の鍵の済みの行（と、主体が人かまだ結んでいない人なら要求元の照らし）を 1 つの writeAtomically で確定し（I9）、
// 要求ごとに要約の記録の行を recordAudit で書く（同じ要求の続きは件数にまとめる）。残すと決めた記録（isAuditKept）を書けなければ 503 で値を返さない

// 要約の記録と応答に残す時間（ミリ秒）。要素の前の残り時間がこれを下回れば、残りの要素を処理しない
export const DISPATCH_RESERVE_MS = 1500;

// 予備の時間のうち、要約の記録と応答だけに残す時間（ミリ秒）。確定しなかった要素の後始末（冪等の鍵の借りの手放し）はこれを超える分だけを使う
export const DISPATCH_SUMMARY_MS = 1000;

// 1 つのトランザクションの組み直しの上限（onConflict が rebuild の件だけが外れたとき、ハンドラーを呼び直して組み直す回数。
// docs/nd-factory/detail/core.md の行の書き手の決定 6）。外れは並んだ書き手の確定のときだけ起きる
export const DISPATCH_REBUILD_LIMIT = 3;

// 認可の対象を要素の指す行でなく主体の利用者自身にする操作（外したログインの行の有無は、冪等の鍵の照合の後にハンドラーが照らす）
const LOGINS_DELETE = "logins.delete";

// 残りの要素を処理せずに要求全体の誤りで返す
class Halt extends Error {
  override name = "Halt";
  readonly problem: Problem;
  constructor(result: Problem) {
    super(`要求を止める（${result.status}）`);
    this.problem = result;
  }
}

const halt = (status: number, reason: string): Halt => new Halt(problem(status, reason));

// 要約の行に書く、要求の中で決まったこと。authz は要求の要素と同じ番号（形の誤りの要素は undefined）
type Seen = { principal: Principal | null; createdUserId: Id<"usr"> | null; items: readonly unknown[]; authz: readonly (ItemAuthz | undefined)[] };

type Request = {
  readonly call: OperationCall;
  readonly deps: DispatchDeps;
  readonly op: OperationDef | null;
  readonly at: string;
  readonly auditId: Id<"aud">;
  readonly log: Logger;
  readonly seen: Seen;
};

const operationTables = new WeakMap<readonly OperationDef[], Map<string, OperationDef>>();

function operationOf(operations: readonly OperationDef[], name: string): OperationDef | null {
  let table = operationTables.get(operations);
  if (table === undefined) {
    table = new Map(operations.map((op) => [op.name, op]));
    operationTables.set(operations, table);
  }
  return table.get(name) ?? null;
}

const failure = (status: number, reason: string, fields?: readonly string[]): ItemResult => (fields === undefined ? { ok: false, status, reason } : { ok: false, status, reason, fields });

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// 記録

function actorOf(req: Request, principal: Principal | null, createdUserId: Id<"usr"> | null): AuditActor {
  const actor: AuditActor = { principal, mcpClientName: req.call.mcpClientName ?? null };
  return createdUserId === null ? actor : actorOfCreatedUser(actor, createdUserId);
}

function entryOf(req: Request, actor: AuditActor, fields: Pick<AuditEntry, "targetIds" | "projectId" | "ownerId" | "result" | "itemIndex" | "setting" | "settings" | "saas">): AuditEntry {
  return { auditId: req.auditId, requestId: req.call.requestId, at: req.at, actor, channel: req.call.channel, operation: req.op?.name ?? null, ...fields };
}

function itemAuditResult(result: ItemResult): AuditResult {
  if (result.ok) return { outcome: "ok", status: 200, reasons: [] };
  return { outcome: "rejected", status: typeof result["status"] === "number" ? result["status"] : 0, reasons: typeof result["reason"] === "string" ? [result["reason"]] : [] };
}

function summaryResult(result: DispatchResult): AuditResult {
  if (result.kind === "problem") return { outcome: "rejected", status: result.status, reasons: result.reason === null ? [] : [result.reason] };
  const reasons = [...new Set(result.items.flatMap((r) => (!r.ok && typeof r["reason"] === "string" ? [r["reason"]] : [])))];
  return { outcome: result.items.every((r) => r.ok) ? "ok" : "partial", status: 200, reasons };
}

const isRefusedStatus = (status: number): boolean => status >= 400 && status < 500;
const isRefusedItem = (result: ItemResult): boolean => isRefusedStatus(itemAuditResult(result).status);

// 断っただけの要求か。書く操作は、1 つでも通るか失敗（5xx）した要素があれば、変えたかもしれないので当てない
function isRefusedRequest(op: OperationDef | null, result: DispatchResult): boolean {
  if (result.kind === "problem") return isRefusedStatus(result.status);
  return op?.access === "read" ? result.items.some(isRefusedItem) : result.items.length > 0 && result.items.every(isRefusedItem);
}

// 要約の行の対象の ID の元。許した鍵（op.auditKeys）ごとに要素の値を集める（行へは ID の形の値だけを auditItem が写す）
function summaryTargets(op: OperationDef | null, items: readonly unknown[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const key of op?.auditKeys ?? []) {
    const values = items.flatMap((item) => {
      const value = record(item)[key];
      return Array.isArray(value) ? value : value === undefined ? [] : [value];
    });
    if (values.length > 0) out[key] = values;
  }
  return out;
}

// 要約の行の置き場。見られたプロジェクトが 1 つに決まるときだけ、その区切りに置く。本人にだけ見せる対象は、ほかの対象があれば数えず、
// それだけの要求なら持ち主の区切りに置く
type SummaryPlace = { readonly projectId: ProjectId; readonly ownerId: Id<"usr"> | undefined };
function summaryPlace(authz: readonly (ItemAuthz | undefined)[]): SummaryPlace | null {
  const allowed = authz.flatMap((a) => (a?.decision === "allow" && a.projectId !== null ? [{ projectId: a.projectId, ownerId: a.ownerId }] : []));
  const shared = allowed.filter((a) => a.ownerId === undefined);
  const [first, ...others] = shared.length > 0 ? shared : allowed;
  return first !== undefined && others.every((a) => a.projectId === first.projectId && a.ownerId === first.ownerId) ? first : null;
}

// 要約の行の対象と結果。プロジェクトの区切りに置くときは、そのプロジェクトで許され、本人にだけ見せる対象でない要素だけから組む（そのプロジェクトを
// 読める人へ、ほかの要素の対象の ID と結果を見せない）。主体の区切りに置くときは、主体が送った要素のすべて
function summaryFields(req: Request, result: DispatchResult): Pick<AuditEntry, "targetIds" | "projectId" | "ownerId" | "result" | "itemIndex"> {
  const { seen } = req;
  const place = summaryPlace(seen.authz);
  if (place === null) return { targetIds: summaryTargets(req.op, seen.items), projectId: null, result: summaryResult(result), itemIndex: null };
  const { projectId, ownerId } = place;
  const shown = seen.items.flatMap((_, i) => {
    const a = seen.authz[i];
    return a?.decision === "allow" && a.projectId === projectId && a.ownerId === ownerId ? [i] : [];
  });
  const items = shown.map((i) => seen.items[i]);
  const visible: DispatchResult = result.kind === "items" ? { kind: "items", items: shown.flatMap((i) => (result.items[i] === undefined ? [] : [result.items[i]])) } : result;
  return { targetIds: summaryTargets(req.op, items), projectId, ...(ownerId === undefined ? {} : { ownerId }), result: summaryResult(visible), itemIndex: null };
}

// 残す要求なら、要約の行を書くか、続く分として数えてから返す。初めの 1 件を書けなければ 503 audit_unavailable で値を返さない。既に 503 の結果は書けなくてもそのまま
async function finish(req: Request, result: DispatchResult): Promise<DispatchResult> {
  const { seen } = req;
  const entry = entryOf(req, actorOf(req, seen.principal, seen.createdUserId), summaryFields(req, result));
  // 要約の行は、区切りを読める人に見せない要素の断りを除いて組む。書くかは、除く前の要求の結果で決める
  if (!isAuditKept({ ...entry, result: summaryResult(result) }, req.op)) return result;
  try {
    await recordAudit(req.deps.db, entry, req.op, req.deps.clock, isRefusedRequest(req.op, result));
    return result;
  } catch (error) {
    req.log.error("要約の記録の行を書けない", { error: errorNameOf(error) });
    return result.kind === "problem" && result.status === 503 ? result : problem(503, "audit_unavailable");
  }
}

// 要求のセッションの取り消しの行の鍵。人とまだ結んでいない人のほかはセッションを持たないため null
function revocationKeyOf(principal: Principal): RowKey | null {
  const session = principal.kind === "human" ? principal : principal.kind === "newcomer" ? principal.login : null;
  return session === null ? null : sessionRevocationKey({ cognito_sub: session.cognitoSub, session_id: session.sessionId } as SessionRevocationRow);
}

// 人の書き込みの要求元の照らし（docs/nd-factory/detail/api.md の「認証と主体」）。主体が人の書く操作で、sessions.delete を除く。
// 要求元の対応の行が今も主体の利用者と結んだ時刻のままであることと、要求元のセッションの取り消しの行が無いことを、書かない条件で照らす。
// まだ結んでいない人は対応の行を持たないため、sessions.create の取り消しの行の 1 件だけを照らす
function requesterGuards(op: OperationDef, principal: Principal): TransactItem[] {
  const revocation = revocationKeyOf(principal);
  if (op.access !== "write" || revocation === null || op.name === SESSIONS_DELETE) return [];
  const notRevoked: TransactItem = { table: "users", op: "check", key: revocation, condition: cond.notExists("pk"), onConflict: "state_mismatch" };
  if (principal.kind !== "human") return op.name === SESSIONS_CREATE ? [notRevoked] : [];
  const binding = cognitoSubjectKey({ cognito_sub: principal.cognitoSub } as CognitoSubjectRow);
  return [
    {
      table: "users",
      op: "check",
      key: binding,
      condition: cond.and(cond.exists("pk"), cond.eq("user_id", principal.userId), cond.eq("bound_auth_time", principal.boundAuthTime)),
      onConflict: "state_mismatch",
    },
    notRevoked,
  ];
}

// 確定の組み立て。件ごとに、どの要素のどの役の件かを持つ（外れた件を要素の結果へ戻すため）。
// 同じ行を指す件は 1 件にまとめるため、1 つの件が複数の持ち手を持つ

type Handled = {
  readonly result: ItemResult;
  readonly writes: readonly TransactItem[];
  readonly conflicts: readonly (WriteConflict | undefined)[];
  // claimIdempotency が fresh で返した借りの行（冪等の鍵を持たない操作は null）。組み直しでも借りたまま使う
  readonly leased: IdempotencyRow | null;
  readonly authz: AllowedAuthz;
  readonly item: unknown;
  readonly createdUserId: Id<"usr"> | null;
  readonly auditSetting: HandlerOutput["auditSetting"];
  readonly auditSettings: HandlerOutput["auditSettings"];
  readonly auditGithub: HandlerOutput["auditGithub"];
  readonly auditBrowser: HandlerOutput["auditBrowser"];
  readonly auditContextExtension: HandlerOutput["auditContextExtension"];
  readonly auditPlugin: HandlerOutput["auditPlugin"];
  readonly auditMfa: HandlerOutput["auditMfa"];
  readonly auditFeature: HandlerOutput["auditFeature"];
  readonly auditSaas: HandlerOutput["auditSaas"];
  readonly auditCounterparts: HandlerOutput["auditCounterparts"];
  // 実行の ID。組み直しの呼び直しでも同じ値を渡す
  readonly attemptId: string;
  readonly afterCommit: HandlerOutput["afterCommit"];
};

const NO_AUDIT: AuditWrite = { item: null, written: () => {} };

type Part = { readonly element: number; readonly writes: readonly TransactItem[]; readonly audit: AuditWrite; readonly counterparts: readonly TransactItem[]; readonly settle: TransactItem | null };

// guarded は要求元の照らしの持ち手
type Owner = { readonly element: number | null; readonly role: "write" | "audit" | "settle" | "guard"; readonly writeIndex: number; readonly guarded: boolean; readonly onConflict: ConflictRule };

type Entry = { readonly item: TransactItem; readonly owner: Owner };

const sameRow = (a: TransactItem, b: TransactItem): boolean => a.table === b.table && a.key.pk === b.key.pk && a.key.sk === b.key.sk;

// 要素の記録の対象の ID の元。作る操作の対象は要素に無いため、成功の結果の item も見る（行へは許した鍵の ID だけが写る）
const elementTargets = (item: unknown, result: ItemResult): Record<string, unknown> => ({ ...(result.ok ? record(result["item"]) : {}), ...record(item) });

// もう一方のプロジェクトの区切りに置く、同じ要素の記録。対象のプロジェクトをその側に替え、元の側のプロジェクトを書かない
function counterpartItems(req: Request, op: OperationDef, entry: AuditEntry, counterparts: NonNullable<HandlerOutput["auditCounterparts"]>): TransactItem[] {
  return counterparts.map(({ projectId, hidesActor }) =>
    auditItem({ ...entry, projectId, targetIds: { ...entry.targetIds, project_id: projectId }, ...(hidesActor ? { actor: { principal: { kind: "system" }, mcpClientName: null } } : {}) }, op, req.deps.clock),
  );
}

function partOf(req: Request, principal: Principal, op: OperationDef, element: number, h: Handled, result: ItemResult, writes: readonly TransactItem[]): Part {
  const entry = entryOf(req, actorOf(req, principal, h.createdUserId), { targetIds: elementTargets(h.item, result), projectId: h.authz.projectId, ...(h.authz.ownerId === undefined ? {} : { ownerId: h.authz.ownerId }), result: itemAuditResult(result), itemIndex: element, ...(result.ok && h.auditSetting !== undefined ? { setting: h.auditSetting } : {}), ...(result.ok && h.auditSettings !== undefined ? { settings: h.auditSettings } : {}), ...(result.ok && h.auditSaas !== undefined ? { saas: h.auditSaas } : {}), ...(result.ok && h.auditGithub !== undefined ? { github: h.auditGithub } : {}), ...(result.ok && h.auditBrowser !== undefined ? { browser: h.auditBrowser } : {}), ...(result.ok && h.auditContextExtension !== undefined ? { contextExtension: h.auditContextExtension } : {}), ...(result.ok && h.auditPlugin !== undefined ? { plugin: h.auditPlugin } : {}), ...(h.auditMfa === undefined ? {} : { mfa: h.auditMfa }), ...(result.ok && h.auditFeature !== undefined ? { feature: h.auditFeature } : {}) });
  return { element, writes, audit: isAuditKept(entry, op) ? auditWriteOf(req.deps.db, entry, op, req.deps.clock, isRefusedItem(result)) : NO_AUDIT, counterparts: result.ok ? counterpartItems(req, op, entry, h.auditCounterparts ?? []) : [], settle: h.leased === null ? null : settleIdempotency(h.leased, result, op, req.deps.clock) };
}

// 同じ行を指す件は 2 回指せないため 1 件にまとめる。書かない照らし（check）は、同じ行の照らしか書き込みの条件へ AND で足す
// （要求元の照らしと同じ行を指す logins.delete の書き込み・全部か無かで要素ごとに同じプロジェクトの行を照らす repositories.add）。
// まとめた件が外れたら、その件のすべての持ち手が外れたとする。書き込みどうしが同じ行を指すのは組み方の誤りで、writeAtomically が断つ
function mergeByRow(entries: readonly Entry[]): { items: TransactItem[]; slots: Owner[][] } {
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

const writeEntry = (item: TransactItem, element: number | null, writeIndex: number): Entry => ({ item, owner: { element, role: "write", writeIndex, guarded: false, onConflict: item.onConflict } });

const guardEntry = (item: TransactItem): Entry => ({ item, owner: { element: null, role: "guard", writeIndex: -1, guarded: true, onConflict: item.onConflict } });

function compose(parts: readonly Part[], guards: readonly TransactItem[]): { items: TransactItem[]; slots: Owner[][] } {
  const own = (item: TransactItem, element: number, role: "audit" | "settle"): Entry => ({ item, owner: { element, role, writeIndex: -1, guarded: false, onConflict: item.onConflict } });
  const entries = parts.flatMap((part) => [
    ...part.writes.map((write, writeIndex) => writeEntry(write, part.element, writeIndex)),
    ...(part.audit.item === null ? [] : [own(part.audit.item, part.element, "audit")]),
    ...part.counterparts.map((item) => own(item, part.element, "audit")),
    ...(part.settle === null ? [] : [own(part.settle, part.element, "settle")]),
  ]);
  return mergeByRow([...entries, ...guards.map(guardEntry)]);
}

// 確定。届かないときは記録の行を含むため 503 audit_unavailable。組み方の誤り（記録の表の書き換え・件の数の越え・同じ行の書き込みの重なり）と表が断った失敗は 503 unavailable
async function commit(req: Request, items: readonly TransactItem[]): Promise<WriteOutcome> {
  try {
    const [only, ...others] = items;
    // 一緒に確定する変更の無い操作の記録は、1 行の書き込みにする
    if (only?.table === "audit" && others.length === 0) return await writeOne(req.deps.db, only, req.log);
    return await writeAtomically(req.deps.db, items, req.log);
  } catch (error) {
    if (error instanceof WriteUnavailableError) throw halt(503, error.includesAudit ? "audit_unavailable" : "unavailable");
    if (error instanceof AuditAppendOnlyError || error instanceof WriteSpecError) req.log.error("ハンドラーが組んだ書き込みを確定しない", { error: error.name });
    throw halt(503, "unavailable");
  }
}

function failedOf(outcome: Extract<WriteOutcome, { ok: false }>, slots: readonly (readonly Owner[])[]): Owner[] {
  return outcome.failed.flatMap((f) => slots[f.index] ?? []);
}

// 外れた件がどれもハンドラーの rebuild の件か（要求元の照らし・記録の行・冪等の鍵の済みの行・ほかの扱いの件が外れていない）。
// 同じ行へまとめた件は持ち手のどれかが rebuild でなければ組み直さない
function rebuildOnly(failed: readonly Owner[]): boolean {
  return failed.length > 0 && failed.every((f) => f.role === "write" && !f.guarded && f.onConflict === "rebuild");
}

// 組み直しの前の照らし。使い切ったら要求全体の 503 unavailable（呼び手は同じ冪等の鍵で送り直せる）、残り時間が足りなければ checkTime の 503
function checkRebuild(req: Request, rebuilds: number): void {
  if (rebuilds >= DISPATCH_REBUILD_LIMIT) {
    req.log.warn("組み直しの上限を使い切った", { rebuilds });
    throw halt(503, "unavailable");
  }
  checkTime(req);
}

type Verdict = { readonly kind: "result"; readonly result: ItemResult } | { readonly kind: "existing"; readonly writeIndex: number };

// 1 つの要素の外れた件を結果へ訳す。要求元の照らし（同じ行へまとめた件を含む）を先に当て、残りはハンドラーが並べた件の順の最初の理由
// （ハンドラーが conflicts に操作の契約の失敗の結果を置いた件はその結果、ほかは onConflict の version_mismatch・state_mismatch）。
// 記録の行が外れたら 503 audit_unavailable、済みの行だけが外れたら（借りを失った）409 in_progress。
// 既にある行から結果を組める return_existing の件が外れたら、付随する書き込みの外れによらず、その件の既にある行から結果を組む（existing）。
// 同じ実行の同じ連番の並行の再送では、先に確定した要求が付随する行（実行の版など）も進めるため、付随する件も外れる。
// 既にある行の結果では付随する書き込みを確定しないため、その外れは結果を決めない。再送そのものを拒む条件（要求元の照らし・記録の行・
// 冪等の鍵の済みの行）は上で先に当て、既にある行の結果を確定するトランザクションでも同じ件を照らし直す
function verdictOf(req: Request, failed: readonly Owner[], conflicts: readonly (WriteConflict | undefined)[]): Verdict {
  const result = (r: ItemResult): Verdict => ({ kind: "result", result: r });
  if (failed.some((f) => f.guarded)) return result(failure(409, "state_mismatch"));
  if (failed.some((f) => f.role === "audit")) throw halt(503, "audit_unavailable");
  // rebuild の件は、ほかの件と一緒に外れたときだけここへ来る（rebuild の件だけなら組み直す）。結果はほかの件で決める
  const own = failed.filter((f) => f.role === "write" && f.onConflict !== "rebuild").sort((a, b) => a.writeIndex - b.writeIndex);
  if (own.length === 0) return result(failure(409, "in_progress"));
  const replayable = own.find((f) => {
    const conflict = conflicts[f.writeIndex];
    return f.onConflict === "return_existing" && conflict !== undefined && "existing" in conflict;
  });
  if (replayable !== undefined) return { kind: "existing", writeIndex: replayable.writeIndex };
  const decisive = own.find((f) => f.onConflict !== "return_existing");
  if (decisive === undefined) {
    req.log.error("既にある行から結果を組む手立ての無い return_existing の件が外れた", {});
    throw halt(503, "unavailable");
  }
  const conflict = conflicts[decisive.writeIndex];
  if (conflict !== undefined && "result" in conflict) return result(conflict.result);
  if (decisive.onConflict === "version_mismatch" || decisive.onConflict === "state_mismatch") return result(failure(409, decisive.onConflict));
  req.log.error("ハンドラーの書き込みの条件が外れた", { failed: own.map((f) => f.onConflict) });
  throw halt(503, "unavailable");
}

// 要素ごと

type ParsedItem = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly fields: string[] };

function parseItems(op: OperationDef, items: readonly unknown[]): ParsedItem[] {
  const schema = op.item;
  if (isPending(schema)) return items.map(() => ({ ok: false, fields: [] }));
  return items.map((item, index) => {
    const parsed = schema.safeParse(item);
    if (parsed.success) return { ok: true, value: parsed.data };
    return { ok: false, fields: [...new Set(parsed.error.issues.map((issue) => [`/${index}`, ...issue.path.map(String)].join("/")))] };
  });
}

function checkTime(req: Request): void {
  if (req.call.remainingMs() < DISPATCH_RESERVE_MS) {
    req.log.warn("関数の残り時間が足りないため残りの要素を処理しない", { reserve_ms: DISPATCH_RESERVE_MS });
    throw halt(503, "unavailable");
  }
}

// taken は全部か無かの操作で、この要求が借りた冪等の鍵の借りの行を集める（確定しなかったときに手放すため）
type Ctx = { readonly req: Request; readonly principal: Principal; readonly sessionRevokedAt: string | null; readonly op: OperationDef; readonly handler: Handler; readonly taken: IdempotencyRow[];
  // 冪等の鍵の済みの行から、前の要求で確定した結果を返した要素の番号。全部か無かで今回の要素が確定しなくても、この結果は置き換えない
  readonly replayed: Set<number>;
  // 要求の中の要素どうしで共有する値（HandlerContext の requestScope）
  readonly requestScope: Map<symbol, unknown>;
};

// 要素の結果を操作の結果の形で照らし、照らした値（形に無い鍵を除いた値）を返す。合わなければ 503 unavailable
function resultOf(c: Ctx, value: unknown): ItemResult {
  const parsed = resultSchemaOf(c.op).safeParse(value);
  if (!parsed.success) {
    c.req.log.error("ハンドラーの結果が操作の形に合わない", {});
    throw halt(503, "unavailable");
  }
  return parsed.data as ItemResult;
}

function checkOutput(c: Ctx, output: HandlerOutput | undefined): HandlerOutput & { readonly conflicts: readonly (WriteConflict | undefined)[] } {
  const conflicts: unknown = output?.conflicts ?? [];
  const valid = output !== null && typeof output === "object" && Array.isArray(output.writes) && Array.isArray(conflicts) && conflicts.length <= output.writes.length;
  if (!valid || output === undefined) {
    c.req.log.error("ハンドラーの戻り値が操作の形に合わない", {});
    throw halt(503, "unavailable");
  }
  if (c.op.access === "read" && output.writes.length > 0) {
    c.req.log.error("読む操作のハンドラーが書き込みを返した", {});
    throw halt(503, "unavailable");
  }
  const checked = (conflicts as unknown[]).map((conflict): WriteConflict | undefined => {
    if (conflict === undefined) return undefined;
    const r = record(conflict);
    if (typeof r["existing"] === "function") return { existing: r["existing"] as (row: StoredRow | null) => ItemResult };
    if ("result" in r) {
      const result = resultOf(c, r["result"]);
      if (!result.ok) return { result };
    }
    c.req.log.error("ハンドラーの外れたときの結果が失敗の結果でない", {});
    throw halt(503, "unavailable");
  });
  return { ...output, result: resultOf(c, output.result), conflicts: checked };
}

// 要求の中で同期に外へ働きかける直前の要求元の照合（docs/nd-factory/detail/api.md の「認証と主体」。契約は types.ts の CheckRequester）。
// 要求元の件と、渡された件があればその件を、1 つのトランザクションで打つ。件を渡さない呼び出しでは、冪等キーの借りをまだ持っているかも照らす。
// 表に届かないときの 503 は控えておき、ハンドラーが例外を握っても dispatch が要求全体の 503 にする。
// 外へ働きかける印（syncOutbound）を持たない操作から呼ばれたら、照合を打たずに要求全体の 503 にする（印の付け忘れを最初の呼び出しで止める。印を持たない操作の
// 確定しなかった借りは、借りの期限の後に中身の違う送り直しで取り直されるため、外へ働きかけると二重の働きかけになり得る）
// refused は照合が外れたときの要素の結果
type RequesterCheck = { refused: ItemResult | null; halted: Halt | null };

async function checkRequesterOf(c: Ctx, state: RequesterCheck, leased: IdempotencyRow | null, writes?: readonly TransactItem[]): Promise<boolean | RequesterVerdict> {
  if (!c.op.syncOutbound) {
    c.req.log.error("外へ働きかける印を持たない操作のハンドラーが要求元の照らしを呼んだ", { operation: c.op.name });
    state.halted = halt(503, "unavailable");
    throw state.halted;
  }
  const passed = writes === undefined ? true : ({ kind: "committed" } as const);
  // 件を渡す logins.delete は、渡した予約の件が二重の働きかけを防ぐ
  const own = writes ?? (leased === null ? [] : [checkLeaseHeld(leased)]);
  const entries = [...own.map((write, writeIndex) => writeEntry(write, null, writeIndex)), ...requesterGuards(c.op, c.principal).map(guardEntry)];
  if (entries.length === 0) return passed;
  const { items, slots } = mergeByRow(entries);
  let outcome: WriteOutcome;
  try {
    outcome = await commit(c.req, items);
  } catch (error) {
    if (error instanceof Halt) state.halted = error;
    throw error;
  }
  if (outcome.ok) return passed;
  const failed = failedOf(outcome, slots);
  // 要求元の件とまとめた件が外れたら、どちらの条件が外れたかによらず要求元の失敗とする
  const requesterFailed = failed.some((f) => f.guarded);
  if (requesterFailed) state.refused = failure(409, "state_mismatch");
  if (writes === undefined) {
    // 外れたのが借りだけなら、取り直した別の要求が処理している
    state.refused ??= failure(409, "in_progress");
    return false;
  }
  if (requesterFailed) return { kind: "requester_failed" };
  return { kind: "write_failed", failed: failed.map((f) => f.writeIndex).sort((a, b) => a - b) };
}

// 冪等の鍵の表の読み書き。失敗（表に届かない・行を読めない）は要求全体の 503 unavailable
async function reachIdempotency<T>(c: Ctx, access: () => Promise<T>): Promise<T> {
  try {
    return await access();
  } catch (error) {
    c.req.log.error("冪等の鍵の表に届かない", { error: errorNameOf(error) });
    throw halt(503, "unavailable");
  }
}

// 冪等の鍵の行がほかの要求の借りの中か、同じ鍵を別の中身で使ったときの要素の結果（借りるときも結果の照会でも同じ）
function idempotencyRefusal(kind: "in_progress" | "reused"): ItemResult {
  return kind === "in_progress" ? failure(409, "in_progress") : failure(422, "idempotency_key_reused");
}

// 冪等の鍵の済みの行の、前の要求で確定した結果を返す。返した要素の番号を控え、全部か無かで今回の要素が確定しなくてもこの結果を置き換えない
function replayedResult(c: Ctx, index: number, result: ItemResult): ItemResult {
  c.replayed.add(index);
  return result;
}

// 結果の照会（#158 の決定 1・2）。冪等キーの行を読むだけで答える。リースを取得せず、ハンドラーを呼ばず、アイテムの記録の行も書かない
async function lookUpResult(c: Ctx, index: number, claim: IdempotencyClaimInput): Promise<ItemResult> {
  const found = await reachIdempotency(c, () => readIdempotency(c.req.deps.db, claim, c.req.deps.clock, c.req.log));
  switch (found.kind) {
    case "replay":
      return replayedResult(c, index, found.result);
    case "in_progress":
    case "reused":
      return idempotencyRefusal(found.kind);
    case "unknown":
      return failure(409, "result_unknown");
  }
}

// sessions.create の保存済みの成功を返す前の、要求のセッションの取り消しの照合（#107。主体が人でもまだ結んでいない人でも打つ）。
// 判定の時点はこの強整合の読みで、行があれば expire_at によらず取り消しとする。読めなければ取り消されていないと確かめられないため、
// 要求全体の 503 unavailable
async function signedOut(c: Ctx): Promise<boolean> {
  const key = revocationKeyOf(c.principal);
  if (key === null) return false;
  try {
    return (await c.req.deps.db.get("users", key, true)) !== null;
  } catch (error) {
    c.req.log.error("取り消しの行を読めない", { error: errorNameOf(error) });
    throw halt(503, "unavailable");
  }
}

// 冪等の鍵の段の結び。要素の結果がここで決まった（done）か、ハンドラーへ進む（go。借りの行は冪等の鍵を持たない操作で null）
type ItemClaim = { readonly kind: "done"; readonly result: ItemResult } | { readonly kind: "go"; readonly leased: IdempotencyRow | null };

// 1 つの要素の冪等の鍵の段。鍵の検査 → 指紋 → 結果の照会か借りるか → 保存済みの成功を返すか、借りを記録してハンドラーへ進む
async function claimItem(c: Ctx, index: number, value: unknown): Promise<ItemClaim> {
  const { req, principal, op } = c;
  const done = (result: ItemResult): ItemClaim => ({ kind: "done", result });
  if (!op.idempotencyKey) return { kind: "go", leased: null };
  const key = record(value)["idempotency_key"];
  if (typeof key !== "string" || key.length === 0) return done(failure(400, "item_invalid", [`/${index}/idempotency_key`]));
  const claim: IdempotencyClaimInput = { principalKey: idempotencyPrincipalKey(principal, op.name), operation: op.name, key, fingerprint: await replayFingerprintOf(op, value), requestId: req.call.requestId, retakeOnChange: !op.syncOutbound };
  if (op.resultOnlyField !== null && record(value)[op.resultOnlyField] === true) return done(await lookUpResult(c, index, claim));
  const claimed = await reachIdempotency(c, () => claimIdempotency(req.deps.db, claim, req.deps.clock, req.log));
  switch (claimed.kind) {
    case "replay":
      // サインインの成功はフロントがセッションの開始として扱うため、サインアウトしたセッションへは返さない
      if (op.name === SESSIONS_CREATE && claimed.result.ok && (await signedOut(c))) return done(failure(409, "state_mismatch"));
      return done(replayedResult(c, index, claimed.result));
    case "in_progress":
    case "reused":
      return done(idempotencyRefusal(claimed.kind));
    case "fresh":
      c.taken.push(claimed.leased);
      return { kind: "go", leased: claimed.leased };
  }
}

// ミッションの証明に閉じる操作を断った答えに付ける、本人が押すページの URL。ほかの主体と操作には付けない
function confirmUrlOf({ op, deps }: Request, principal: Principal, item: unknown): { readonly url?: string } {
  if ((principal.kind !== "mission" && !isFromTab(principal)) || op === null || op.missionClosed === null || !deps.webOrigin) return {};
  return { url: `${deps.webOrigin}${missionClosedPath(op.missionClosed, item)}` };
}

// 1 つの要素の、形 → 見えない・人だけの要素・役割（authorize が決めた）→ 冪等の鍵（結果の照会はここで終わる）→ ハンドラー
async function prepare(c: Ctx, index: number, parsed: ParsedItem, authz: ItemAuthz | undefined): Promise<ItemResult | Handled> {
  if (!parsed.ok) return failure(400, "item_invalid", parsed.fields);
  if (authz === undefined || authz.decision === "deny") {
    const denied = failure(authz?.status ?? 404, authz?.reason ?? "not_found");
    return authz?.reason === "human_only" ? { ...denied, ...confirmUrlOf(c.req, c.principal, parsed.value) } : denied;
  }
  const claimed = await claimItem(c, index, parsed.value);
  if (claimed.kind === "done") return claimed.result;
  // 実行の ID はアイテムごとにここで 1 つ作り、組み直しの呼び直しは Handled に持たせた同じ値で呼ぶ
  return handle(c, parsed.value, authz, claimed.leased, v4());
}

// ハンドラーを呼び、戻り値を照らす。組み直しでは同じ要素・借りの行・実行の ID のまま呼び直す（ハンドラーは行を読み直す）
async function handle(c: Ctx, value: unknown, authz: AllowedAuthz, leased: IdempotencyRow | null, attemptId: string): Promise<ItemResult | Handled> {
  const { req, principal } = c;
  const requester: RequesterCheck = { refused: null, halted: null };
  let output: HandlerOutput | undefined;
  try {
    output = await c.handler(value, {
      principal,
      channel: req.call.channel,
      authz,
      clock: req.deps.clock,
      db: req.deps.db,
      sessionRevokedAt: c.sessionRevokedAt,
      checkRequester: ((writes?: readonly TransactItem[]) => checkRequesterOf(c, requester, leased, writes)) as CheckRequester,
      attemptId,
      requestScope: c.requestScope,
    });
  } catch (error) {
    if (error instanceof Halt) throw error;
    req.log.error("ハンドラーが想定しない例外を投げた", { error: errorNameOf(error) });
    throw halt(503, "unavailable");
  }
  if (requester.halted !== null) throw requester.halted;
  // 外へ働きかける前の照らしが外れた要素は、ハンドラーの戻り値によらず何も確定しない
  if (requester.refused !== null) return requester.refused;
  // 結果を確定しない戻り値は、result・writes・conflicts を読まずに 409 in_progress。何も書かず、冪等キーのリースも解放しない
  if (output !== null && typeof output === "object" && output.unsettled === true) return failure(409, "in_progress");
  const checked = checkOutput(c, output);
  const createdUserId = principal.kind === "newcomer" ? (checked.createdUserId ?? null) : null;
  return { result: checked.result, writes: checked.writes, conflicts: checked.conflicts, leased, authz, item: value, createdUserId, auditSetting: checked.auditSetting, auditSettings: checked.auditSettings, auditGithub: checked.auditGithub, auditBrowser: checked.auditBrowser, auditContextExtension: checked.auditContextExtension, auditPlugin: checked.auditPlugin, auditMfa: checked.auditMfa, auditFeature: checked.auditFeature, auditSaas: checked.auditSaas, auditCounterparts: checked.auditCounterparts, attemptId, afterCommit: checked.afterCommit };
}

const isHandled = (p: ItemResult | Handled): p is Handled => "writes" in p && "leased" in p;

// return_existing の件の既にある行を強い整合で読み、ハンドラーの組み方で今回の結果にする
async function existingResult(c: Ctx, h: Handled, writeIndex: number): Promise<ItemResult> {
  const write = h.writes[writeIndex];
  const conflict = h.conflicts[writeIndex];
  if (write === undefined || conflict === undefined || !("existing" in conflict)) throw halt(503, "unavailable");
  let value: unknown;
  try {
    value = conflict.existing(await c.req.deps.db.get(write.table, write.key, true));
  } catch (error) {
    c.req.log.error("既にある行から結果を組めない", { error: errorNameOf(error) });
    throw halt(503, "unavailable");
  }
  return resultOf(c, value);
}

// 要素ごとの確定。状態を書かず冪等の鍵も押さえていない要素は、要約の行だけに残す。
// 外れた件がどれも rebuild の件なら、ハンドラーを呼び直して組み直したトランザクションを確定し直す（DISPATCH_REBUILD_LIMIT 回まで）
async function settleElement(c: Ctx, index: number, handled: Handled): Promise<ItemResult> {
  const { req, principal, op } = c;
  const guards = requesterGuards(op, principal);
  let h = handled;
  let outcome: WriteOutcome;
  let slots: Owner[][];
  for (let rebuilds = 0; ; rebuilds += 1) {
    if (op.access === "read" || (h.writes.length === 0 && h.leased === null)) return h.result;
    const part = partOf(req, principal, op, index, h, h.result, h.writes);
    const composed = compose([part], guards);
    slots = composed.slots;
    outcome = await commit(req, composed.items);
    if (outcome.ok) {
      part.audit.written();
      // 要約の主体は利用者を作ったトランザクションが確定してから替える
      if (h.createdUserId !== null) req.seen.createdUserId = h.createdUserId;
      try {
        await h.afterCommit?.();
      } catch (error) {
        req.log.warn("確定の後の仕事が終わらなかった", { operation: op.name, error: errorNameOf(error) });
      }
      return h.result;
    }
    if (!rebuildOnly(failedOf(outcome, slots))) break;
    checkRebuild(req, rebuilds);
    const again = await handle(c, h.item, h.authz, h.leased, h.attemptId);
    if (!isHandled(again)) return again;
    h = again;
  }
  const verdict = verdictOf(req, failedOf(outcome, slots), h.conflicts);
  if (verdict.kind === "result") return verdict.result;

  // 既にある行（同じ実行の同じ連番の事象など）: その行に当たる結果を返す。付随する状態の書き込みは確定せず、
  // 要素の記録の行と冪等の鍵の済みの行（と要求元の照らし）だけを確定する
  const result = await existingResult(c, h, verdict.writeIndex);
  const replay: Handled = { ...h, createdUserId: null };
  const part = partOf(req, principal, op, index, replay, result, []);
  const again = compose([part], guards);
  // 続く分の記録は数えるだけなので、確定する件が無いことがある
  const second: WriteOutcome = again.items.length === 0 ? { ok: true } : await commit(req, again.items);
  if (second.ok) {
    part.audit.written();
    return result;
  }
  const last = verdictOf(req, failedOf(second, again.slots), []);
  if (last.kind === "result") return last.result;
  throw halt(503, "unavailable");
}

async function eachItem(c: Ctx, parsed: readonly ParsedItem[], authz: readonly (ItemAuthz | undefined)[]): Promise<ItemResult[]> {
  const results: ItemResult[] = [];
  for (const [index, item] of parsed.entries()) {
    checkTime(c.req);
    const p = await prepare(c, index, item, authz[index]);
    results.push(isHandled(p) ? await settleElement(c, index, p) : p);
  }
  return results;
}

// 全部か無かで確定しなかったとき、この要求が借りた冪等の鍵を手放す。借りの行の version と incarnation を条件に消す（releaseIdempotency）ため、
// 取り直された行・済みの行と、手放しや表の期限の後に同じ鍵で借り直した行は残す。
// 手放せなかった鍵は、外へ働きかけない操作なら借りの期限の後に中身の違う送り直しでも取り直せる。外へ働きかける操作の借りは、中身が同じ送り直しだけが取り直す（中身が違えば 422）。どちらも要求の結果は変えない。
// 後始末は要約の記録と応答の時間（DISPATCH_SUMMARY_MS）を食わない。残り時間がそれを超える分だけを使い、鍵ごとの手放しを並べて打ち、
// その時間で終わらなければ待たずに返す（終わらなかった手放しは借りの行の条件つきのため、後で届いても他の要求の行を消さない）
async function releaseTaken(c: Ctx): Promise<void> {
  const leases = c.taken.splice(0);
  if (leases.length === 0) return;
  const budget = c.req.call.remainingMs() - DISPATCH_SUMMARY_MS;
  if (budget <= 0) {
    c.req.log.warn("残り時間が足りないため冪等の鍵の借りを手放さない", { count: leases.length });
    return;
  }
  const release = async (leased: IdempotencyRow): Promise<void> => {
    try {
      await writeAtomically(c.req.deps.db, [releaseIdempotency(leased)], c.req.log);
    } catch (error) {
      c.req.log.warn("確定しなかった要素の冪等の鍵の借りを手放せない", { error: errorNameOf(error) });
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), budget);
  });
  try {
    const done = await Promise.race([Promise.all(leases.map(release)).then(() => "done" as const), expired]);
    if (done === "expired") c.req.log.warn("後始末の時間内に冪等の鍵の借りを手放し終えない", { count: leases.length });
  } finally {
    clearTimeout(timer);
  }
}

// 全部か無か: すべての要素の書き込みを 1 つの writeAtomically に集め（要求元の照らしは 1 回）、要素の失敗が 1 つでもあれば確定しない。
// 確定しなければ（要素の失敗・件の数の越え・条件の外れ・確定の失敗）、借りた冪等の鍵を手放し、直した送り直しが in_progress や idempotency_key_reused にならないようにする
async function allOrNothing(c: Ctx, parsed: readonly ParsedItem[], authz: readonly (ItemAuthz | undefined)[]): Promise<ItemResult[]> {
  let committed = false;
  try {
    const results = await allOrNothingOnce(c, parsed, authz, () => (committed = true));
    return results;
  } finally {
    if (!committed) await releaseTaken(c);
  }
}

async function allOrNothingOnce(c: Ctx, parsed: readonly ParsedItem[], authz: readonly (ItemAuthz | undefined)[], onCommitted: () => void): Promise<ItemResult[]> {
  const { req, principal, op } = c;
  const prepared: (ItemResult | Handled)[] = [];
  for (const [index, item] of parsed.entries()) {
    checkTime(req);
    prepared.push(await prepare(c, index, item, authz[index]));
  }
  const notApplied = failure(409, "not_applied");
  // 今回確定しなかった要素の結果だけを置き換える。前の要求で確定した結果（冪等の鍵の送り直し）は、ほかの要素の失敗によらずそのまま返す。
  // 組み立ての規則はダミーの送り手と同じ contracts の keepReplayed・unappliedOnFailure に置く
  const replayed = (element: number) => c.replayed.has(element);
  const unapplied = (results: readonly ItemResult[], to: (r: ItemResult, element: number) => ItemResult): ItemResult[] => keepReplayed(results, replayed, to);
  for (let rebuilds = 0; ; rebuilds += 1) {
    const results = prepared.map((p) => (isHandled(p) ? p.result : p));
    const unappliedResults = unappliedOnFailure(results, (r) => r.ok, replayed, notApplied);
    if (unappliedResults !== null) return unappliedResults;

    const parts = prepared.flatMap((p, index) => (isHandled(p) && (p.writes.length > 0 || p.leased !== null) ? [partOf(req, principal, op, index, p, p.result, p.writes)] : []));
    if (parts.length === 0) {
      onCommitted();
      return results;
    }
    const { items, slots } = compose(parts, requesterGuards(op, principal));
    // 変化の印の行も同じトランザクションに入る
    if (withMarks(items).length > TRANSACT_MAX_ITEMS) {
      req.log.error("全部か無かの書き込みが 1 つのトランザクションに収まらない", { count: items.length });
      throw halt(503, "unavailable");
    }
    const outcome = await commit(req, items);
    if (outcome.ok) {
      for (const part of parts) part.audit.written();
      onCommitted();
      return results;
    }
    const failed = failedOf(outcome, slots);
    if (rebuildOnly(failed)) {
      // 外れた件を返した要素のハンドラーだけを呼び直す。外れていない要素の書き込みはそのまま使う
      checkRebuild(req, rebuilds);
      for (const element of new Set(failed.map((f) => f.element))) {
        const p = element === null ? undefined : prepared[element];
        if (element === null || p === undefined || !isHandled(p)) continue;
        prepared[element] = await handle(c, p.item, p.authz, p.leased, p.attemptId);
      }
      continue;
    }
    if (failed.some((f) => f.role === "audit")) throw halt(503, "audit_unavailable");
    // 要求元の照らしの件が外れたら、どの要素も 409 state_mismatch
    if (failed.some((f) => f.guarded)) return unapplied(results, () => failure(409, "state_mismatch"));
    return unapplied(results, (_, element) => {
      const mine = failed.filter((f) => f.element === element);
      const p = prepared[element];
      // rebuild の件だけが外れた要素は、ほかの要素の外れで確定しなかっただけ
      if (mine.length === 0 || p === undefined || !isHandled(p) || rebuildOnly(mine)) return notApplied;
      const verdict = verdictOf(req, mine, p.conflicts);
      // 全部か無かでは既にある行の結果を返さない（ほかの要素とともに確定しない）
      return verdict.kind === "result" ? verdict.result : failure(409, "state_mismatch");
    });
  }
}

// logins.delete の認可の対象は、要素が指すログインの組の行でなく認証した主体の利用者自身（読み手に外すログインの行を引かせない）
function authzItemOf(op: OperationDef, principal: Principal, item: unknown): unknown {
  return op.name === LOGINS_DELETE && isSelf(principal) ? { user_id: principal.userId } : item;
}

// 受けた方法が POST でない・表に無い HTTP の経路・受け口と操作の受け口の食い違い（MCP の受け口は利用者向けの操作を呼ぶ）。認証の前に断る。無ければ null
function endpointFaultOf({ call, op }: Request): Problem | null {
  // 表に無い HTTP の経路（操作の名前は空で、記録の行の操作は null）
  if (call.fault?.status === 404) return problem(404, null);
  const expected = call.endpoint === "mcp" ? "user" : call.endpoint;
  return call.fault?.status === 405 || (op !== null && op.endpoint !== expected) ? problem(405, null) : null;
}

type Refused = { readonly ok: false; readonly problem: Problem };
const refused = (result: Problem): Refused => ({ ok: false, problem: result });

// 要求の主体。MCP の tools/call は serveMcp が決めた主体のまま続ける
async function identify({ call, deps, log }: Request): Promise<{ readonly ok: true; readonly principal: Principal; readonly sessionRevokedAt: string | null } | Refused> {
  if (call.principal !== undefined) return { ok: true, principal: call.principal, sessionRevokedAt: null };
  const auth = await authenticate({ endpoint: call.endpoint, operation: call.operation, token: call.token, agentConnection: call.agentConnection ?? null }, { ...deps.auth, db: deps.db, seatsOf: (userId) => deps.scope.seatsOf(userId), log });
  if (auth.ok) return auth;
  return refused(auth.reason === "unavailable" ? problem(503, "unavailable") : problem(401, auth.reason));
}

// 形の通った要素だけを認可へ渡し、答えを要素の番号に戻す。人だけ・委任の種類は要求全体で、見えない・人だけの要素・役割は要素ごとに決まる
async function authorizeItems(req: Request, principal: Principal, op: OperationDef, parsed: readonly ParsedItem[]): Promise<{ readonly ok: true; readonly authz: readonly (ItemAuthz | undefined)[] } | Refused> {
  const { deps, log } = req;
  const valid = parsed.flatMap((p, i) => (p.ok ? [{ index: i, value: p.value }] : []));
  let decision;
  try {
    decision = await authorize(principal, op, valid.map((v) => authzItemOf(op, principal, v.value)), deps.scope, log, deps.confirmationStage, deps.stepUp);
  } catch (error) {
    log.error("認可の読み手が失敗した", { error: errorNameOf(error) });
    return refused(problem(503, "unavailable"));
  }
  // 要求全体を断るときの URL は、最初の要素の場所にする
  if ("reject" in decision) return refused({ ...problem(403, decision.reject), ...(decision.reject === "human_only" ? confirmUrlOf(req, principal, valid[0]?.value) : {}) });
  const authz: (ItemAuthz | undefined)[] = parsed.map(() => undefined);
  for (const [i, { index }] of valid.entries()) authz[index] = decision.items[i];
  return { ok: true, authz };
}

async function run(req: Request): Promise<DispatchResult> {
  const { call, deps, op } = req;
  const endpointFault = endpointFaultOf(req);
  if (endpointFault !== null) return finish(req, endpointFault);

  const identified = await identify(req);
  if (!identified.ok) return finish(req, identified.problem);
  const { principal, sessionRevokedAt } = identified;
  req.seen.principal = principal;

  // 本文の形（HTTP は readHttpCall が見つけた誤り、MCP の入口は arguments.items を同じ順で照らす）
  const bodyFault = call.fault?.status === 400 ? call.fault : bodyFaultOf(call.items, op);
  if (bodyFault !== null) return finish(req, problem(400, bodyFault.reason, bodyFault.capacity));
  req.seen.items = call.items;

  // 形の未定か、ハンドラーの表に無い操作
  const handler = op === null ? undefined : deps.handlers[op.name];
  if (op === null || isPending(op.item) || isPending(op.result) || handler === undefined) {
    req.log.error("操作の形が未定かハンドラーが無い", {});
    return finish(req, problem(503, "unavailable"));
  }

  const parsed = parseItems(op, call.items);
  const authorized = await authorizeItems(req, principal, op, parsed);
  if (!authorized.ok) return finish(req, authorized.problem);
  const { authz } = authorized;
  req.seen.authz = authz;

  const c: Ctx = { req, principal, sessionRevokedAt, op, handler, taken: [], replayed: new Set(), requestScope: new Map() };
  try {
    const results = op.allOrNothing === null ? await eachItem(c, parsed, authz) : await allOrNothing(c, parsed, authz);
    return await finish(req, { kind: "items", items: results });
  } catch (error) {
    if (error instanceof Halt) return finish(req, error.problem);
    throw error;
  }
}

export const dispatch = (call: OperationCall, deps: DispatchDeps): Promise<DispatchResult> => meterReads((readUnits) => dispatched(call, deps, readUnits));

async function dispatched(call: OperationCall, deps: DispatchDeps, readUnits: () => number): Promise<DispatchResult> {
  const started = deps.clock.epochMs();
  // 受け口はログの文脈の必須の endpoint が持つ（起点が受け口ごとに渡す）
  const log = deps.log.child({ channel: call.channel, operation: call.operation });
  const req: Request = {
    call,
    deps,
    op: operationOf(deps.operations, call.operation),
    at: deps.clock.iso(),
    auditId: newId("aud", deps.clock),
    log,
    seen: { principal: null, createdUserId: null, items: [], authz: [] },
  };
  let result: DispatchResult;
  try {
    result = await withStateChangeLog(log, () => run(req));
  } catch (error) {
    // 想定しない失敗は 503 にし、500 を返さない
    log.error("振り分けで想定しない失敗", { error: errorNameOf(error) });
    result = await finish(req, problem(503, "unavailable"));
  }
  await flushAudits(deps.db, deps.clock, log, call.remainingMs() - DISPATCH_SUMMARY_MS);
  // 要求の終わりに 1 行。要素の中身・token・応答の値は出さない
  const fields = {
    access: req.op?.access ?? null,
    items: Array.isArray(call.items) ? call.items.length : 0,
    principal: req.seen.principal?.kind ?? null,
    outcome: summaryResult(result).outcome,
    status: result.kind === "problem" ? result.status : 200,
    duration_ms: deps.clock.epochMs() - started,
    read_units: readUnits(),
    ...readingOf(),
    ...writtenOf(),
  };
  const warning = readWarningOf(fields.read_units);
  if (result.kind === "problem" && result.status === 503) log.error("要求を終えた", fields);
  else if (warning !== null) log.warn("要求を終えた", { ...fields, ...warning });
  else log.info("要求を終えた", fields);
  return result;
}
