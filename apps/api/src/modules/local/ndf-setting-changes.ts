import { type MachineNdfChange, NDF_CHANGE_BATCH_MAX, type NdfSettingResultsRequest, type NdfSettingsResponse } from "@nd-factory/contracts/machine-endpoint";
import {
  type MachineRow,
  NDF_CHANGES_SHOWN_MAX,
  NDF_PC_PLACE,
  ndfChangeCodec,
  ndfChangeKey,
  type NdfChangeRow,
  type NdfSettingDefinition,
  ndfUserReceiptCodec,
  ndfUserReceiptKey,
  type NdfUserReceiptRow,
  ndfUserSettingsCodec,
  ndfUserSettingsKey,
  type NdfUserSettingsRow,
  type NdfWritableScope,
} from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import { ndfSettingRefusal, sameNdfValue } from "@nd-factory/core/ndf-setting";
import { readOwnerMachines } from "../machines/rows.ts";
import { load, loadAll } from "../projects/rows.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachine } from "./inputs.ts";
import { readDefinitions } from "./ndf-settings.ts";
import { ANY } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// ndf設定の変更（#752。detail/ndf-settings.md の「正本と受け渡し」）。ユーザーの設定はここが正本で、すぐ保存する。
// 所有PC の設定の正本は PC のファイルなので、変更を残して nd ランタイムに渡し、結果を受ける。どちらも、書けるかを PC から届いた定義で照らす。
// 定義は「PC だけ」の場所（nd ランタイムが組み立てたイメージの NDF）のものだけを使う。セッションの中から定義を偽っても、書ける範囲は変わらない

const DAY_MS = 86_400_000;
// 渡せないまま期限が切れるまでと、終わった変更を残す長さ
const KEEP_MS = 30 * DAY_MS;
// ユーザーの設定の全体の大きさの上限（JSON のバイト）。DynamoDB の 1 行（400 KB）に収める
const USER_VALUES_MAX_BYTES = 100_000;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const STARTED = refuse(409, "ndf_setting_change_started");
const expireAt = (ms: number): number => Math.floor(ms / 1000);

const readMachineChanges = async (db: Db, machineId: string): Promise<NdfChangeRow[]> => (await loadAll<NdfChangeRow>(db, ndfChangeCodec, `MACHINE#${machineId}`, "NDF_CHANGE#", "local")).map((l) => l.row);
const readUserSettings = async (db: Db, userId: string): Promise<NdfUserSettingsRow | null> => (await load<NdfUserSettingsRow>(db, ndfUserSettingsCodec, ndfUserSettingsKey({ user_id: userId }), "local"))?.row ?? null;
const readReceipt = async (db: Db, machineId: string): Promise<NdfUserReceiptRow | null> => (await load<NdfUserReceiptRow>(db, ndfUserReceiptCodec, ndfUserReceiptKey({ machine_id: machineId }), "local"))?.row ?? null;

const isOpen = (row: NdfChangeRow, nowMs: number): boolean => (row.state === "pending" || row.state === "handed") && nowMs - Date.parse(row.created_at) < KEEP_MS;
// 閉じていないが、期限が切れた
const isExpiredChange = (row: NdfChangeRow, nowMs: number): boolean => (row.state === "pending" || row.state === "handed") && !isOpen(row, nowMs);

// PC に渡す変更を古い順に返す。結果を受けていない変更と同じキーの変更は、結果が出るまで渡さない
function dueChanges(rows: readonly NdfChangeRow[], nowMs: number): NdfChangeRow[] {
  const open = rows.filter((row) => isOpen(row, nowMs));
  const handed = new Set(open.filter((row) => row.state === "handed").map((row) => row.key));
  return open.filter((row) => row.state === "handed" || !handed.has(row.key)).sort((a, b) => (a.change_id < b.change_id ? -1 : 1));
}

type Patch = Partial<Pick<NdfChangeRow, "state" | "current" | "text" | "expire_at">>;
const patched = (row: NdfChangeRow, patch: Patch, nowMs: number, onConflict: TransactItem["onConflict"]): TransactItem => ({
  table: "local",
  op: "update",
  key: ndfChangeKey(row),
  update: [...Object.entries({ ...patch, updated_at: new Date(nowMs).toISOString() }).map(([path, value]) => ({ kind: "set" as const, path, value })), { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
  onConflict,
});
const closed = (row: NdfChangeRow, patch: Patch & Pick<NdfChangeRow, "state">, nowMs: number, onConflict: TransactItem["onConflict"]): TransactItem => patched(row, { ...patch, expire_at: expireAt(nowMs + KEEP_MS) }, nowMs, onConflict);

// ---- 画面 ----

type CreateItem = { readonly machine_id: string; readonly scope: NdfWritableScope; readonly key: string; readonly value: string | null; readonly expected: string | null };
type Given = { readonly item: CreateItem; readonly ctx: HandlerContext; readonly userId: Id<"usr">; readonly machine: MachineRow; readonly nowMs: number };

const addChange = ({ item, userId, ctx, nowMs }: Given, over: Pick<NdfChangeRow, "machine_id" | "expected" | "state" | "settings_version">): { row: Pick<NdfChangeRow, "change_id" | "state">; write: TransactItem } => {
  const now = new Date(nowMs).toISOString();
  const row = {
    version: 1,
    change_id: newId("nsc", ctx.clock),
    user_id: userId,
    key: item.key,
    value: item.value,
    current: null,
    text: "",
    created_at: now,
    updated_at: now,
    // 渡す前の変更は、期限が切れたことを画面で知らせる間も残す
    expire_at: expireAt(nowMs + (over.state === "pending" ? 2 * KEEP_MS : KEEP_MS)),
    ...over,
  };
  return { row, write: putIfAbsent({ table: "local", item: rowToCreate(ndfChangeCodec, row), onConflict: "fail" }) };
};

const done = ({ item }: Given, { row, write }: ReturnType<typeof addChange>, writes: readonly TransactItem[], wake: () => Promise<unknown>): HandlerOutput => ({
  result: { ok: true, item: { change_id: row.change_id, state: row.state } },
  writes: [write, ...writes],
  auditSetting: { scope: item.scope, key: item.key, action: item.value === null ? "remove" : item.expected === null ? "add" : "change" },
  afterCommit: async () => {
    await wake();
  },
});

// 所有PC の変更。渡す前の同じキーの変更は、この変更に置き換える
async function changeOnPc(deps: LocalDeps, given: Given): Promise<HandlerOutput> {
  const { item, ctx, userId, machine, nowMs } = given;
  const definitions = await readDefinitions(ctx.db, machine.machine_id, NDF_PC_PLACE, nowMs);
  if (definitions === null) return refuse(409, "ndf_setting_not_read");
  const refusal = ndfSettingRefusal(definitions.find((d) => d.key === item.key), "pc", item.value);
  if (refusal !== null) return refuse(409, refusal);
  const same = (await readMachineChanges(ctx.db, machine.machine_id)).filter((row) => row.key === item.key && isOpen(row, nowMs));
  // 渡した変更の結果を待つ間に重ねた変更は、渡した値の上に書く
  const handed = same.find((row) => row.state === "handed");
  const added = addChange(given, { machine_id: machine.machine_id, expected: handed === undefined ? item.expected : handed.value, state: "pending", settings_version: null });
  const replaced = same.filter((row) => row.state === "pending").map((row) => closed(row, { state: "withdrawn" }, nowMs, "rebuild"));
  return done(given, added, replaced, () => wakeMachines(deps, ctx.db, userId, { type: "settings", machineId: machine.machine_id }));
}

// ユーザーの設定の変更。すべての PC へ渡るので、どの PC の定義にも合う値だけを受ける。キーを知らない前の NDF の PC は、値を使わないだけなので妨げない
async function changeOnUser(deps: LocalDeps, given: Given): Promise<HandlerOutput> {
  const { item, ctx, userId, nowMs } = given;
  const settings = await readUserSettings(ctx.db, userId);
  const values = settings?.values ?? [];
  const current = values.find((v) => v.key === item.key)?.value ?? null;
  if (!sameNdfValue(current, item.expected)) return refuse(409, "ndf_setting_changed");
  // 保存してある値は、どの NDF も知らなくなったキーでも消せる
  if (item.value !== null) {
    const all = await Promise.all((await readOwnerMachines(ctx.db, userId)).map((m) => readDefinitions(ctx.db, m.machine_id, NDF_PC_PLACE, nowMs)));
    const read = all.flatMap((definitions) => (definitions === null ? [] : [definitions]));
    if (read.length === 0) return refuse(409, "ndf_setting_not_read");
    const known = read.flatMap((definitions): NdfSettingDefinition[] => definitions.filter((d) => d.key === item.key));
    const refusal = known.length === 0 ? "ndf_setting_not_allowed" : known.map((d) => ndfSettingRefusal(d, "user", item.value)).find((r) => r !== null);
    if (refusal != null) return refuse(409, refusal);
  }
  const next = [...values.filter((v) => v.key !== item.key), ...(item.value === null ? [] : [{ key: item.key, value: item.value }])].sort((a, b) => (a.key < b.key ? -1 : 1));
  if (Buffer.byteLength(JSON.stringify(next)) > USER_VALUES_MAX_BYTES) return refuse(409, "ndf_setting_invalid");
  const version = (settings?.version ?? 0) + 1;
  const row = rowToCreate(ndfUserSettingsCodec, { version, user_id: userId, values: next, updated_at: new Date(nowMs).toISOString() });
  const write: TransactItem = { ...putIfAbsent({ table: "local", item: row, onConflict: "rebuild" }), condition: settings === null ? cond.notExists("pk") : cond.eq("version", settings.version) };
  return done(given, addChange(given, { machine_id: null, expected: item.expected, state: "applied", settings_version: version }), [write], () => wakeMachines(deps, ctx.db, userId, { type: "settings" }));
}

// 持ち主本人のログインだけ（委任は操作の印 human_only で認可が断つ）
const createHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const item = raw as CreateItem;
  const { principal } = ctx;
  const machine = principal.kind === "human" ? await ownMachine(ctx, item.machine_id) : null;
  if (principal.kind !== "human" || machine === null) return NOT_FOUND;
  // 無い値の削除
  if (item.value === null && item.expected === null) return refuse(409, "ndf_setting_changed");
  const given: Given = { item, ctx, userId: principal.userId, machine, nowMs: ctx.clock.epochMs() };
  return item.scope === "pc" ? await changeOnPc(deps, given) : await changeOnUser(deps, given);
};

const withdrawHandler: Handler = async (raw, ctx) => {
  const item = raw as { readonly machine_id: string; readonly change_id: string };
  const machine = ctx.principal.kind === "human" ? await ownMachine(ctx, item.machine_id) : null;
  const changeId = parseId("nsc", item.change_id);
  if (machine === null || changeId === null) return NOT_FOUND;
  const nowMs = ctx.clock.epochMs();
  const row = (await load<NdfChangeRow>(ctx.db, ndfChangeCodec, ndfChangeKey({ change_id: changeId, user_id: machine.user_id, machine_id: machine.machine_id }), "local"))?.row;
  if (row === undefined) return NOT_FOUND;
  if (row.state !== "pending") return STARTED;
  return { result: { ok: true, item: { change_id: row.change_id, state: "withdrawn" } }, writes: [closed(row, { state: "withdrawn" }, nowMs, "state_mismatch")], conflicts: [{ result: STARTED.result }] };
};

// ユーザーの設定の正本と、最近の変更と結果
const getHandler: Handler = async (raw, ctx) => {
  const machine = await ownMachine(ctx, (raw as { readonly machine_id: string }).machine_id);
  if (machine === null) return NOT_FOUND;
  const userId = machine.user_id as Id<"usr">;
  const nowMs = ctx.clock.epochMs();
  // 登録を終えていないか止めている PC は、渡す先に数えない
  const machines = (await readOwnerMachines(ctx.db, userId)).filter((m) => m.state === "online");
  const [settings, receipts, onPc, onUser] = await Promise.all([
    readUserSettings(ctx.db, userId),
    Promise.all(machines.map(async (m) => ({ machine: m, receipt: await readReceipt(ctx.db, m.machine_id) }))),
    readMachineChanges(ctx.db, machine.machine_id),
    loadAll<NdfChangeRow>(ctx.db, ndfChangeCodec, `USER#${userId}`, "NDF_CHANGE#", "local"),
  ]);
  const deliveredOf = (version: number) => {
    const got = receipts.filter(({ receipt }) => receipt !== null && receipt.problem === null && receipt.settings_version >= version);
    return { done: got.length, total: machines.length, here_at: got.find((r) => r.machine.machine_id === machine.machine_id)?.receipt?.reported_at ?? null };
  };
  const changes = [...onPc, ...onUser.map((l) => l.row)]
    .filter((row) => row.expire_at * 1000 > nowMs)
    .sort((a, b) => (a.change_id < b.change_id ? 1 : -1))
    .slice(0, NDF_CHANGES_SHOWN_MAX)
    .map((row) => ({
      change_id: row.change_id,
      scope: row.machine_id === null ? "user" : "pc",
      key: row.key,
      value: row.value,
      state: isExpiredChange(row, nowMs) ? "expired" : row.state,
      current: row.current,
      text: row.text,
      delivered: row.settings_version === null ? null : deliveredOf(row.settings_version),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  const user_problems = receipts.flatMap(({ machine: m, receipt }) => (receipt === null || receipt.problem === null || receipt.settings_version !== settings?.version ? [] : [{ machine_id: m.machine_id, name: m.name, text: receipt.problem }]));
  return { result: { ok: true, item: { machine_id: machine.machine_id, user_values: settings?.values ?? [], user_problems, changes } }, writes: [] };
};

export const ndfSettingChangeHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "ndf_setting_changes.get": getHandler,
  "ndf_setting_changes.create": createHandler(deps),
  "ndf_setting_changes.withdraw": withdrawHandler,
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

type Owned = Pick<MachineRow, "machine_id" | "user_id">;

// 渡すべき変更か、まだ受け取っていないユーザーの設定があるか。読めなければ無いものとする（次のハートビートで知らせる）
export async function hasNdfSettingChanges(db: Db, machine: Owned, nowMs: number): Promise<boolean> {
  try {
    const [changes, settings, receipt] = await Promise.all([readMachineChanges(db, machine.machine_id), readUserSettings(db, machine.user_id), readReceipt(db, machine.machine_id)]);
    return dueChanges(changes, nowMs).length > 0 || (settings !== null && (receipt?.settings_version ?? 0) < settings.version);
  } catch {
    return false;
  }
}

// ユーザーの設定の全体と、渡す変更。渡した変更は handed にして、取り下げを止める。並んだ取り下げに負けた変更は渡さない
export async function ndfSettingsForMachine(db: Db, machine: Owned, nowMs: number): Promise<Pick<NdfSettingsResponse, "user" | "changes">> {
  const settings = await readUserSettings(db, machine.user_id);
  const changes: MachineNdfChange[] = [];
  for (const row of dueChanges(await readMachineChanges(db, machine.machine_id), nowMs).slice(0, NDF_CHANGE_BATCH_MAX)) {
    if (row.state === "pending" && !(await writeAtomically(db, [patched(row, { state: "handed" }, nowMs, "fail")])).ok) continue;
    const { change_id, key, value, expected } = row;
    changes.push({ change_id, key, value, expected });
  }
  return { user: settings === null ? null : { version: settings.version, values: settings.values }, changes };
}

// 変更の結果と、ユーザーの設定を受け取った結果を残す。渡していないか、もう結果を受けた変更は closed
export async function ndfSettingResultsCreate(db: Db, machine: Owned, request: NdfSettingResultsRequest, nowMs: number): Promise<("recorded" | "closed")[]> {
  const { user } = request;
  if (user !== undefined) {
    const item = rowToCreate(ndfUserReceiptCodec, { version: 1, machine_id: machine.machine_id, settings_version: user.version, problem: user.problem, reported_at: new Date(nowMs).toISOString() });
    await writeAtomically(db, [{ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY }]);
  }
  const results: ("recorded" | "closed")[] = [];
  for (const { change_id, state, current, text } of request.results) {
    const row = (await load<NdfChangeRow>(db, ndfChangeCodec, ndfChangeKey({ change_id, ...machine }), "local"))?.row;
    const recorded = row?.state === "handed" && (await writeAtomically(db, [closed(row, { state, current, text }, nowMs, "fail")])).ok;
    results.push(recorded ? "recorded" : "closed");
  }
  return results;
}
