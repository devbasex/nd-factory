import { createHash } from "node:crypto";
import { type DirectKind, isDirectChange, isDirectKind } from "@nd-factory/contracts/direct-setting-changes";
import type { SettingPlanOutcome, SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { expireAfterDays } from "@nd-factory/contracts/rows/common";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { type ChangedSetting, changedSettingValue, SETTING_CHANGE_KEEP_DAYS, settingChangeCodec, settingChangeKey, type SettingChangeRow } from "@nd-factory/contracts/rows/local/setting-changes";
import { type RequestedSettingChange, type SettingPlanChange, settingPlanCodec, settingPlanKey, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import { secretShapeIn } from "@nd-factory/contracts/secret-shapes";
import type { Clock } from "@nd-factory/core/clock";
import { mergeByRow, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { humanContextOf, type Operate, sessionPlanningContextOf } from "../operate.ts";
import { load, loadAll, repositoriesOf } from "../projects/rows.ts";
import { whenFlagOn } from "../saas/index.ts";
import type { LocalDeps } from "./index.ts";
import { isExpired } from "./rows.ts";
import type { Call } from "./setting-plan-calls.ts";
import { failedWith } from "./setting-plan-rows.ts";
import { type OwnProject, ownProjectChange, ownProjectOf } from "./setting-plans-development.ts";
import { callOf, openPlansOf, operateOf, type PlanAudit, plannedChange, type PlanScope, planWrites, prepare, type ReadableSettings, settingPlansCreate, settingSessionOf } from "./setting-plans.ts";

// 確認なしの変更と、前の値への戻し（#3977。issues/3877/design.md の「確認なしで変えられる設定の一覧」「データ構造」）。
// 設定の書き込みは持たず、フロントがふだん呼ぶ操作を本人の権限で呼ぶ。設定の行・変更の記録・操作の記録を、同じトランザクションで書く

type DirectChange = Extract<RequestedSettingChange, { kind: DirectKind }>;
type Machine = Pick<MachineRow, "machine_id" | "user_id">;
type Refused = Extract<SettingPlanOutcome, { result: "refused" }>;
/** 1 回の要求を通して使うもの */
type Asked = { readonly deps: LocalDeps; readonly db: Db; readonly clock: Clock; readonly machine: Machine; readonly request: SettingPlanRequest & { readonly request_id: string }; readonly audit: PlanAudit; readonly own: OwnProject; readonly scope: PlanScope };
/** 確かめ終えた要求。writes を 1 回のトランザクションで書けたら、outcome を返す */
type Ready = { readonly outcome: SettingPlanOutcome; readonly writes: readonly TransactItem[] };

const refused = (reason: string, index: number | null = null): Refused => ({ result: "refused", reason, index });
const reasonOf = ({ result }: HandlerOutput): string => String(result["reason"]);

/**
 * 同じ要求なら同じ値になる ID（UUIDv7 の形）。頭の時刻は要求の ID から取り、残りはセッションと要求の ID と要求の中の番号の要約値にする。
 * ほかのセッションが同じ要求の ID を送っても、別の ID になる
 */
function idOfRequest<K extends "scg" | "spl">(kind: K, { session_id, request_id }: Asked["request"], index: number): Id<K> {
  const hash = createHash("sha256").update(JSON.stringify([kind, session_id, request_id, index])).digest("hex");
  return `${kind}_${request_id.slice(0, 13)}-7${hash.slice(0, 3)}-8${hash.slice(3, 6)}-${hash.slice(6, 18)}`;
}

// ---- 行 ----

const readChange = async (db: Db, userId: Id<"usr">, changeId: string): Promise<SettingChangeRow | null> => (await load(db, settingChangeCodec, settingChangeKey({ user_id: userId, change_id: changeId }), "local"))?.row ?? null;

function recordOf(clock: Clock, row: Omit<SettingChangeRow, "schema_version" | "incarnation" | "changed_at" | "expire_at">): TransactItem {
  const changed_at = clock.iso();
  return putIfAbsent({ table: "local", item: rowToCreate(settingChangeCodec, { ...row, changed_at, expire_at: expireAfterDays(changed_at, SETTING_CHANGE_KEEP_DAYS) }), onConflict: "state_mismatch" });
}

/** 変えた操作の、操作の記録の行。プロジェクトの持ち主が読めるよう、プロジェクトの区切りに残す。前の値と新しい値は書かない */
const auditOf = ({ audit, request, own }: Asked, operation: Call["operation"], changeId: string, index: number): TransactItem =>
  audit({ itemIndex: index + 1, operation, projectId: own.projectId as Id<"prj">, targetIds: { session_id: request.session_id, project_id: own.projectId, change_id: changeId } });

/** 同じ要求が前に通っていれば、そのときの結果。変更の記録も案も無ければ null */
async function earlierOutcome({ db, request, own }: Asked): Promise<SettingPlanOutcome | null> {
  const count = Math.max(request.changes.length, 1);
  const rows = await Promise.all(Array.from({ length: count }, (_, index) => readChange(db, own.userId, idOfRequest("scg", request, index))));
  const changed = rows.filter((row) => row !== null);
  const [first] = changed;
  if (first !== undefined) return { result: "changed", changed: changed.map(({ change_id, setting }) => ({ change_id, setting })), ...(first.plan_id === undefined ? {} : { plan_id: first.plan_id }) };
  const planId = idOfRequest("spl", request, 0);
  const plan = await load(db, settingPlanCodec, settingPlanKey({ user_id: own.userId, plan_id: planId }), "local");
  return plan === null ? null : { result: "planned", plan_id: planId };
}

// ---- 変える ----

/** 変えた種類と対象と、前の値と新しい値 */
function settingOf(change: DirectChange, { before, item }: Call): ChangedSetting {
  if (change.kind === "project_rename") return { kind: change.kind, target_id: change.project_id, before: { name: String(before.name) }, after: { name: change.name } };
  const { github_repo, doc_branch, doc_paths } = change;
  return { kind: change.kind, target_id: String(item["repo_id"]), github_repo, before: { doc_branch: before.doc_branch ?? null, doc_paths: before.doc_paths ?? [] }, after: { doc_branch, doc_paths } };
}

/** 記録に値を残すので、秘密の形の文字がある変更は受けない */
const looksSecret = (change: DirectChange): boolean => (change.kind === "project_rename" ? [change.name] : [...change.doc_paths, change.doc_branch ?? ""]).some((text) => secretShapeIn(text) !== null);

type Direct = { readonly index: number; readonly call: Call; readonly setting: ChangedSetting; readonly writes: readonly TransactItem[] };
type Sorted = { readonly direct: Direct } | { readonly planned: SettingPlanChange } | { readonly reason: string };

/** 変更 1 件を、すぐ変えるか、案にするか、断るかに分ける。すぐ変えるのは、オーガナイザーが頼んだ、一覧の条件に合うものだけ */
async function sortedChange({ deps, db, clock, machine, request, own, scope }: Asked, plans: readonly SettingPlanRow[], proposed: RequestedSettingChange, index: number): Promise<Sorted> {
  const placed = await ownProjectChange(db, clock, { project_id: own.projectId, machine_id: machine.machine_id }, own, plans, proposed);
  if ("reason" in placed) return placed;
  const { change } = placed;
  if (isDirectKind(change)) {
    if (looksSecret(change)) return { reason: "value_looks_secret" };
    if (request.role === "organizer") {
      const prepared = await prepare(operateOf(deps), humanContextOf(db, clock, own.userId), own.userId, change);
      if (!prepared.ok) return { reason: reasonOf(prepared.output) };
      const setting = settingOf(change, prepared.call);
      if (isDirectChange(change, setting.before)) return { direct: { index, call: prepared.call, setting, writes: prepared.output.writes } };
    }
  }
  const planned = await plannedChange(deps, sessionPlanningContextOf(db, clock, own.userId), own.userId, scope, change, { ...placed, own });
  return "reason" in planned ? planned : { planned: { ...planned, state: "open" } };
}

// 「変える前の値」に、プロジェクトの今の名前を持つ案の種類
const NAMED_BY_PROJECT: ReadonlySet<string> = new Set(["project_transfer", "project_archive", "secret_share"]);

/** 同じ要求で名前がすぐ変わるなら、案に残す名前も新しい名前にする。前の名前のままだと、確定のときに今の値と違い、確定できない */
function withNewName(entry: SettingPlanChange, direct: readonly Direct[]): SettingPlanChange {
  const name = direct.map(({ setting }) => (setting.kind === "project_rename" ? setting.after.name : undefined)).find((renamed) => renamed !== undefined);
  if (name === undefined || entry.names.project === null) return entry;
  return { ...entry, names: { ...entry.names, project: name }, before: NAMED_BY_PROJECT.has(entry.change.kind) ? { ...entry.before, name } : entry.before };
}

/** 同じ設定を 2 回変える要求の、2 回目の番号。どちらが残るかを決められないので断る */
function repeatedIndex(changes: readonly RequestedSettingChange[]): number | null {
  const keys = changes.map((change) => (!isDirectKind(change) ? null : change.kind === "project_rename" ? change.kind : `${change.kind}#${change.github_repo.toLowerCase()}`));
  const index = keys.findIndex((key, at) => key !== null && keys.indexOf(key) < at);
  return index < 0 ? null : index;
}

/** 変更の全体を確かめ、書くものを組む。1 件でも断られたら、何も書かない */
async function readyChange(asked: Asked): Promise<Ready | Refused> {
  const { db, clock, machine, request, audit, own } = asked;
  const { session_id, role } = request;
  if (role !== "organizer" && role !== "butler") return refused("role_read_only");
  const repeated = repeatedIndex(request.changes);
  if (repeated !== null) return refused("item_invalid", repeated);
  const plans = (await openPlansOf(db, own.userId, clock.epochMs())).filter((row) => row.session_id === session_id);
  const direct: Direct[] = [];
  const planned: SettingPlanChange[] = [];
  for (const [index, proposed] of request.changes.entries()) {
    const sorted = await sortedChange(asked, plans, proposed, index);
    if ("reason" in sorted) return refused(sorted.reason, index);
    if ("direct" in sorted) direct.push(sorted.direct);
    else planned.push(sorted.planned);
  }
  const at = { user_id: own.userId, machine_id: machine.machine_id, session_id };
  const plan = planned.length === 0 ? null : await planWrites(db, clock, { ...at, role, changes: planned.map((entry) => withNewName(entry, direct)) }, idOfRequest("spl", request, 0));
  const planWritten = plan === null ? [] : [...plan.writes, audit({ itemIndex: request.changes.length + 1, targetIds: { session_id, plan_id: plan.planId } })];
  if (plan !== null && direct.length === 0) return { outcome: { result: "planned", plan_id: plan.planId }, writes: planWritten };
  const rest = plan === null ? {} : { plan_id: plan.planId };
  const changed = direct.map(({ index, setting }) => ({ change_id: idOfRequest("scg", request, index), setting }));
  const changeWrites = direct.flatMap(({ index, call, setting, writes }) => {
    const change_id = idOfRequest("scg", request, index);
    return [...writes, recordOf(clock, { ...at, change_id, changed_by: "organizer", project_id: own.projectId, setting, ...rest }), auditOf(asked, call.operation, change_id, index)];
  });
  return { outcome: { result: "changed", changed, ...rest }, writes: [...changeWrites, ...planWritten] };
}

// ---- 戻す ----

/** 前の値に戻す変更。リポジトリの名前は、記録の後に変わり得るので今の行から引く。対象が無ければ null */
async function changeBack(db: Db, { project_id, setting }: SettingChangeRow): Promise<DirectChange | null> {
  if (setting.kind === "project_rename") return { kind: setting.kind, project_id, ...setting.before };
  const repository = (await repositoriesOf(db, project_id)).find(({ row }) => row.repo_id === setting.target_id)?.row;
  return repository === undefined ? null : { kind: setting.kind, project_id, github_repo: repository.github_repo, ...setting.before };
}

type Reverted = { readonly ok: true; readonly operation: Call["operation"]; readonly setting: ChangedSetting; readonly of: SettingChangeRow; readonly writes: readonly TransactItem[] } | { readonly ok: false; readonly output: HandlerOutput; readonly current?: Refused["current"] };

/**
 * 確認なしで変えた設定を、前の値へ戻す書き込み（設定の行と、戻しの記録の行）。本人の権限で、今の値が記録の新しい値と同じときだけ戻す。違えば、後の変更を消さないよう断り、今の値を返す。
 * 操作の記録は、呼び手が同じトランザクションに足す。セッションの AI に限らず、本人の操作からも呼べるよう、セッションと役は呼び手が照らす
 */
async function revertedChange(operate: Operate, ctx: HandlerContext, userId: Id<"usr">, changeId: string, made: Pick<SettingChangeRow, "change_id" | "changed_by">): Promise<Reverted> {
  const row = await readChange(ctx.db, userId, changeId);
  const change = row === null || isExpired(row.expire_at, ctx.clock.epochMs()) ? null : await changeBack(ctx.db, row);
  if (row === null || change === null) return { ok: false, output: failedWith("not_found") };
  const prepared = await prepare(operate, ctx, userId, change, row.setting.after);
  if (!prepared.ok) return { ok: false, output: prepared.output, ...(prepared.current === undefined ? {} : { current: changedSettingValue.parse(prepared.current) }) };
  const { machine_id, session_id, project_id } = row;
  const setting = settingOf(change, prepared.call);
  const record = recordOf(ctx.clock, { user_id: userId, machine_id, session_id, project_id, setting, reverts: row.change_id, ...made });
  return { ok: true, operation: prepared.call.operation, setting, of: row, writes: [...prepared.output.writes, record] };
}

/** セッションのオーガナイザーの戻し。同じセッションが変えたものだけを戻す。ほかのセッションの変更は、在ることも教えない */
async function readyRevert(asked: Asked): Promise<Ready | Refused> {
  const { deps, db, clock, request, own } = asked;
  const { role, change_id: changeId = "" } = request;
  if (role !== "organizer") return refused(role === "butler" ? "revert_organizer_only" : "role_read_only");
  const row = await readChange(db, own.userId, changeId);
  if (row?.session_id !== request.session_id || row.project_id !== own.projectId) return refused("not_found");
  const change_id = idOfRequest("scg", request, 0);
  const reverted = await revertedChange(operateOf(deps), humanContextOf(db, clock, own.userId), own.userId, changeId, { change_id, changed_by: "organizer" });
  if (!reverted.ok) return { ...refused(reasonOf(reverted.output)), ...(reverted.current === undefined ? {} : { current: reverted.current }) };
  return { outcome: { result: "changed", changed: [{ change_id, setting: reverted.setting }] }, writes: [...reverted.writes, auditOf(asked, reverted.operation, change_id, 0)] };
}

// ---- 本人の操作 ----

/** 本人の、期限の内の変更の記録（新しい順） */
const openChangesOf = async (db: Db, userId: Id<"usr">, nowMs: number): Promise<SettingChangeRow[]> =>
  (await loadAll(db, settingChangeCodec, `USER#${userId}`, "SETTING_CHANGE#", "local"))
    .map(({ row }) => row)
    .filter((row) => !isExpired(row.expire_at, nowMs))
    .sort((a, b) => b.changed_at.localeCompare(a.changed_at) || b.change_id.localeCompare(a.change_id));

/** 変えた設定の、今の値。対象がもう無ければ null */
async function currentOf(db: Db, clock: Clock, userId: Id<"usr">, row: SettingChangeRow): Promise<ChangedSetting["before"] | null> {
  const change = await changeBack(db, row);
  const call = change === null ? null : await callOf({ db, clock, userId }, change);
  return change === null || call === null ? null : settingOf(change, call).before;
}

/** 同じ対象は 1 回だけ読む */
function readOnce<T>(read: (row: SettingChangeRow) => Promise<T>, keyOf: (row: SettingChangeRow) => string): (row: SettingChangeRow) => Promise<T> {
  const reads = new Map<string, Promise<T>>();
  return (row) => {
    const key = keyOf(row);
    const known = reads.get(key) ?? read(row);
    reads.set(key, known);
    return known;
  };
}

/** そのセッションで変えた設定の記録。本人のログインだけに返す。席を失ったプロジェクトのものは、名前も今の値も出さない */
const listHandler: Handler = async (raw, { principal, db, clock }) => {
  const { machine_id, session_id } = raw as Pick<SettingChangeRow, "machine_id" | "session_id">;
  if (principal.kind !== "human") return failedWith("not_found");
  const { userId } = principal;
  const projectOf = readOnce(({ project_id }) => ownProjectOf(db, userId, { project_id }), ({ project_id }) => project_id);
  const valueOf = readOnce((row) => currentOf(db, clock, userId, row), ({ setting }) => setting.target_id);
  const rows = (await openChangesOf(db, userId, clock.epochMs())).filter((row) => row.machine_id === machine_id && row.session_id === session_id);
  const items = await Promise.all(
    rows.map(async (row) => {
      if ((await projectOf(row)) === null) return [];
      const { change_id, project_id, changed_by, setting, reverts, changed_at } = row;
      return [{ change_id, session_id, project_id, changed_by, setting, ...(reverts === undefined ? {} : { reverts }), current: await valueOf(row), changed_at }];
    }),
  );
  return { result: { ok: true, items: items.flat(), next_cursor: null }, writes: [] };
};

/** 本人の「元に戻す」。設定と変更の記録は、dispatch が操作の記録と同じトランザクションで書く */
const revertHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const { change_id: reverts } = raw as Pick<SettingChangeRow, "change_id">;
    if (ctx.principal.kind !== "human") return failedWith("not_found");
    const { userId } = ctx.principal;
    const answer = (change_id: string, { project_id, session_id }: Pick<SettingChangeRow, "project_id" | "session_id">) => ({
      result: { ok: true as const, item: { change_id, reverts, project_id, session_id } },
      auditCounterparts: [{ projectId: project_id as Id<"prj">, hidesActor: false }],
    });
    // もう戻してあれば、別のキーで届いても 2 回目は書かない
    const made = (await openChangesOf(ctx.db, userId, ctx.clock.epochMs())).find((row) => row.reverts === reverts);
    if (made !== undefined) return { ...answer(made.change_id, made), writes: [] };
    const change_id = newId("scg", ctx.clock);
    const reverted = await revertedChange(operateOf(deps), ctx, userId, reverts, { change_id, changed_by: "person" });
    if (!reverted.ok) return reverted.output;
    // 並んだ書き込みで外れたら読み直す。同時に届いた同じ戻しは「もう戻してある」に、ほかの変更は state_mismatch になる
    return { ...answer(change_id, reverted.of), writes: reverted.writes.map((write) => ({ ...write, onConflict: "rebuild" as const })) };
  };

export function settingChangeHandlers(deps: LocalDeps): Readonly<Record<string, Handler>> {
  const whenOn = (handler: Handler): Handler => whenFlagOn(deps.flags ?? { isOn: async () => false }, "session_settings", handler);
  return { "setting_changes.list": whenOn(listHandler), "setting_changes.revert": whenOn(revertHandler(deps)) };
}

// ---- 要求 ----

// 並んだ書き込みで外れたときに、読み直して組み直す回数の上限
const ATTEMPTS = 3;

/** 確かめて、1 回のトランザクションで書く。同じ要求が前に通っていれば、何も書かずにそのときの結果を返す */
async function settle(asked: Asked): Promise<SettingPlanOutcome> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const earlier = await earlierOutcome(asked);
    if (earlier !== null) return earlier;
    const ready = await (asked.request.mode === "revert" ? readyRevert(asked) : readyChange(asked));
    if ("result" in ready) return ready;
    // 変更ごとの操作が、同じプロジェクトの行と席の行を照らす。トランザクションは同じ行を 2 回指せない
    const { items } = mergeByRow(ready.writes.map((item) => ({ item, owner: null })));
    if ((await writeAtomically(asked.db, items)).ok) return ready.outcome;
  }
  return refused("state_mismatch");
}

/**
 * セッションの、設定の要求を受ける。mode が change か revert なら、ここで変えるか戻す。ほかは、今の設定の読み出しと設定の案（setting-plans.ts）へ渡す。
 * 変えられるのは、トグル session_settings が On の開発のセッションだけで、対象は自分のプロジェクトに限る
 */
export async function settingRequestsCreate(deps: LocalDeps, db: Db, clock: Clock, machine: Machine, request: SettingPlanRequest, audit: PlanAudit, readable: ReadableSettings): Promise<SettingPlanOutcome> {
  const { mode, request_id, session_id } = request;
  if ((mode !== "change" && mode !== "revert") || request_id === undefined) return await settingPlansCreate(deps, db, clock, machine, request, audit, readable);
  const session = await settingSessionOf(deps, db, machine, session_id);
  if ("reason" in session) return refused(session.reason);
  if (session.isMission) return refused("change_not_in_mission");
  if (!session.isOwnOpen || !readable.project) return refused("not_mission");
  const own = await ownProjectOf(db, machine.user_id as Id<"usr">, session.container);
  if (own === null) return refused("not_found");
  const scope: PlanScope = { changes: request.changes, accountGroup: session.container.account_group, sendsHeld: readable.held === true };
  return await settle({ deps, db, clock, machine, request: { ...request, request_id }, audit, own, scope });
}
