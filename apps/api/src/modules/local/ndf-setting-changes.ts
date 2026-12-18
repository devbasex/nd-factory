import { type MachineNdfChange, NDF_CHANGE_BATCH_MAX, type NdfSettingResultsRequest, type NdfSettingsResponse } from "@nd-factory/contracts/machine-endpoint";
import {
  type MachineRow,
  NDF_CHANGES_SHOWN_MAX,
  NDF_PC_PLACE,
  ndfChangeCodec,
  ndfChangeKey,
  type NdfChangeRow,
  type NdfHostScope,
  type NdfSettingDefinition,
  ndfUserReceiptCodec,
  ndfUserReceiptKey,
  type NdfUserReceiptRow,
  ndfUserSettingsCodec,
  ndfUserSettingsKey,
  type NdfUserSettingsRow,
} from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import { ndfSettingRefusal, sameNdfValue } from "@nd-factory/core/ndf-setting";
import { supportsFeature } from "../machines/features.ts";
import { readOwnerMachines } from "../machines/rows.ts";
import { load, loadAll } from "../projects/rows.ts";
import { hiddenContainers } from "./consultations.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachine } from "./inputs.ts";
import { containerStateOf, readDefinitions } from "./ndf-settings.ts";
import { duePulls, isExpiredPull, pullCreateHandler, pullResultsCreate, pullsForMachine, readPulls, withdrawnPull } from "./ndf-setting-pulls.ts";
import { ANY, patchedRow } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// ndf設定の変更（#752。detail/ndf-settings.md の「正本と受け渡し」）。ユーザーの設定はここが正本で、すぐ保存する。
// 所有PC とコンテナの設定の正本は PC とコンテナのファイルなので、変更を残して nd ランタイムに渡し、結果を受ける。どれも、書けるかを PC から届いた定義で照らす。
// ユーザーと所有PC では「PC だけ」の場所（nd ランタイムが組み立てたイメージの NDF）の定義だけを使う。セッションの中から定義を偽っても、書ける範囲は変わらない。
// コンテナの変更は、そのコンテナの NDF の定義を使う。偽っても、値が届くのはそのコンテナの中だけである

const DAY_MS = 86_400_000;
// 渡せないまま期限が切れるまでと、終わった変更を残す長さ
const KEEP_MS = 30 * DAY_MS;
// ユーザーの設定の全体の大きさの上限（JSON のバイト）。DynamoDB の 1 行（400 KB）に収める
const USER_VALUES_MAX_BYTES = 100_000;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const STARTED = refuse(409, "ndf_setting_change_started");
const expireAt = (ms: number): number => Math.floor(ms / 1000);

// 所有PC の変更と、コンテナの変更（NDF_CHANGE_IN#）
const readMachineChanges = async (db: Db, machineId: string): Promise<NdfChangeRow[]> => (await loadAll<NdfChangeRow>(db, ndfChangeCodec, `MACHINE#${machineId}`, "NDF_CHANGE", "local")).map((l) => l.row);
const readUserSettings = async (db: Db, userId: string): Promise<NdfUserSettingsRow | null> => (await load<NdfUserSettingsRow>(db, ndfUserSettingsCodec, ndfUserSettingsKey({ user_id: userId }), "local"))?.row ?? null;
const readReceipt = async (db: Db, machineId: string): Promise<NdfUserReceiptRow | null> => (await load<NdfUserReceiptRow>(db, ndfUserReceiptCodec, ndfUserReceiptKey({ machine_id: machineId }), "local"))?.row ?? null;

const isOpen = (row: NdfChangeRow, nowMs: number): boolean => (row.state === "pending" || row.state === "handed") && nowMs - Date.parse(row.created_at) < KEEP_MS;
// 閉じていないが、期限が切れた
const isExpiredChange = (row: NdfChangeRow, nowMs: number): boolean => (row.state === "pending" || row.state === "handed") && !isOpen(row, nowMs);

type Target = Pick<NdfChangeRow, "place" | "key">;
const isSameTarget = (a: Target, b: Target): boolean => a.place === b.place && a.key === b.key;

type Owned = Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids" | "places" | "runtime_version" | "runtime_features">;
type Due = { readonly row: NdfChangeRow; readonly gone: boolean };

// PC が受け取る変更を古い順に返す。結果を受けていない変更と同じ所の同じキーの変更は、結果が出るまで渡さない。
// コンテナの変更は、動いているコンテナの分だけを渡す。gone は、コンテナが無くなったので、渡さずに取り消す変更
async function dueChanges(db: Db, machine: Owned, nowMs: number): Promise<Due[]> {
  const open = (await readMachineChanges(db, machine.machine_id)).filter((row) => isOpen(row, nowMs));
  const places = [...new Set(open.flatMap((row) => row.place ?? []))];
  const states = new Map(await Promise.all(places.map(async (place) => [place, await containerStateOf(db, machine, place)] as const)));
  const handed = open.filter((row) => row.state === "handed");
  return open
    .flatMap((row): Due[] => {
      if (row.place !== undefined) {
        const state = states.get(row.place) ?? null;
        if (state === null || state === "removed") return [{ row, gone: true }];
        if (state !== "running" || !supportsFeature(machine, "container_settings")) return [];
      }
      return row.state === "handed" || !handed.some((h) => isSameTarget(h, row)) ? [{ row, gone: false }] : [];
    })
    .sort((a, b) => (a.row.change_id < b.row.change_id ? -1 : 1));
}

type Patch = Partial<Pick<NdfChangeRow, "state" | "current" | "text" | "expire_at">>;
const patched = (row: NdfChangeRow, patch: Patch, nowMs: number, onConflict: TransactItem["onConflict"]): TransactItem => patchedRow(ndfChangeKey(row), row.version, patch, nowMs, onConflict);
const closed = (row: NdfChangeRow, patch: Patch & Pick<NdfChangeRow, "state">, nowMs: number, onConflict: TransactItem["onConflict"]): TransactItem => patched(row, { ...patch, expire_at: expireAt(nowMs + KEEP_MS) }, nowMs, onConflict);

// ---- 画面 ----

type CreateItem = { readonly machine_id: string; readonly place?: string; readonly scope: NdfHostScope; readonly key: string; readonly value: string | null; readonly expected: string | null };
type Given = { readonly item: CreateItem; readonly ctx: HandlerContext; readonly userId: Id<"usr">; readonly machine: MachineRow; readonly nowMs: number };

const addChange = ({ item, userId, ctx, nowMs }: Given, over: Pick<NdfChangeRow, "machine_id" | "place" | "expected" | "state" | "settings_version">): { row: Pick<NdfChangeRow, "change_id" | "state">; write: TransactItem } => {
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

// コンテナの変更。変える先が無ければ 404
async function changeOnContainer(deps: LocalDeps, given: Given): Promise<HandlerOutput> {
  const { item: { place }, ctx, machine } = given;
  const state = place === undefined ? null : await containerStateOf(ctx.db, machine, place);
  if (place === undefined || state === null || state === "removed") return NOT_FOUND;
  if (!supportsFeature(machine, "container_settings")) return refuse(409, "runtime_outdated");
  return await changeOnMachine(deps, given, place);
}

// 所有PC（place が undefined）かコンテナの変更。渡す前の同じ所の同じキーの変更は、この変更に置き換える
async function changeOnMachine(deps: LocalDeps, given: Given, place: string | undefined): Promise<HandlerOutput> {
  const { item, ctx, userId, machine, nowMs } = given;
  const definitions = await readDefinitions(ctx.db, machine.machine_id, place ?? NDF_PC_PLACE, nowMs);
  if (definitions === null) return refuse(409, "ndf_setting_not_read");
  const refusal = ndfSettingRefusal(definitions.find((d) => d.key === item.key), item.scope, item.value);
  if (refusal !== null) return refuse(409, refusal);
  const same = (await readMachineChanges(ctx.db, machine.machine_id)).filter((row) => isSameTarget(row, { place, key: item.key }) && isOpen(row, nowMs));
  // 渡した変更の結果を待つ間に重ねた変更は、渡した値の上に書く
  const handed = same.find((row) => row.state === "handed");
  const added = addChange(given, { machine_id: machine.machine_id, ...(place === undefined ? {} : { place }), expected: handed === undefined ? item.expected : handed.value, state: "pending", settings_version: null });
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
  switch (item.scope) {
    case "user":
      return await changeOnUser(deps, given);
    case "pc":
      return await changeOnMachine(deps, given, undefined);
    case "container":
      return await changeOnContainer(deps, given);
  }
};

const withdrawPull = async ({ db }: HandlerContext, machineId: string, changeId: string, nowMs: number): Promise<HandlerOutput> => {
  const row = (await readPulls(db, machineId)).find((r) => r.change_id === changeId);
  if (row === undefined) return NOT_FOUND;
  if (row.state !== "pending") return STARTED;
  return { result: { ok: true, item: { change_id: row.change_id, state: "withdrawn" } }, writes: [withdrawnPull(row, nowMs)], conflicts: [{ result: STARTED.result }] };
};

const withdrawHandler: Handler = async (raw, ctx) => {
  const item = raw as { readonly machine_id: string; readonly change_id: string };
  const machine = ctx.principal.kind === "human" ? await ownMachine(ctx, item.machine_id) : null;
  const changeId = parseId("nsc", item.change_id);
  if (machine === null || changeId === null) return NOT_FOUND;
  const nowMs = ctx.clock.epochMs();
  const row = (await readMachineChanges(ctx.db, machine.machine_id)).find((r) => r.change_id === changeId);
  if (row === undefined) return await withdrawPull(ctx, machine.machine_id, changeId, nowMs);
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
  const [settings, receipts, onMachine, onUser, pullRows, hidden] = await Promise.all([
    readUserSettings(ctx.db, userId),
    Promise.all(machines.map(async (m) => ({ machine: m, receipt: await readReceipt(ctx.db, m.machine_id) }))),
    readMachineChanges(ctx.db, machine.machine_id),
    loadAll<NdfChangeRow>(ctx.db, ndfChangeCodec, `USER#${userId}`, "NDF_CHANGE#", "local"),
    readPulls(ctx.db, machine.machine_id),
    hiddenContainers(ctx, [machine.machine_id]),
  ]);
  const deliveredOf = (version: number) => {
    const got = receipts.filter(({ receipt }) => receipt !== null && receipt.problem === null && receipt.settings_version >= version);
    return { done: got.length, total: machines.length, here_at: got.find((r) => r.machine.machine_id === machine.machine_id)?.receipt?.reported_at ?? null };
  };
  const changes = [...onMachine.filter((row) => row.place === undefined || !hidden.has(row.place)), ...onUser.map((l) => l.row)]
    .filter((row) => row.expire_at * 1000 > nowMs)
    .sort((a, b) => (a.change_id < b.change_id ? 1 : -1))
    .slice(0, NDF_CHANGES_SHOWN_MAX)
    .map((row) => ({
      change_id: row.change_id,
      scope: row.machine_id === null ? "user" : row.place === undefined ? "pc" : "container",
      place: row.place ?? null,
      key: row.key,
      value: row.value,
      state: isExpiredChange(row, nowMs) ? "expired" : row.state,
      current: row.current,
      text: row.text,
      delivered: row.settings_version === null ? null : deliveredOf(row.settings_version),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  const pulls = pullRows
    .filter((row) => row.expire_at * 1000 > nowMs && !hidden.has(row.place))
    .sort((a, b) => (a.change_id < b.change_id ? 1 : -1))
    .slice(0, NDF_CHANGES_SHOWN_MAX)
    .map((row) => ({
      change_id: row.change_id,
      repository: row.repository,
      changes: row.changes.map(({ key, value }) => ({ key, value })),
      state: isExpiredPull(row, nowMs) ? "expired" : row.state,
      number: row.number,
      conflicts: row.conflicts,
      problem: row.problem,
      text: row.text,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  const user_problems = receipts.flatMap(({ machine: m, receipt }) => (receipt === null || receipt.problem === null || receipt.settings_version !== settings?.version ? [] : [{ machine_id: m.machine_id, name: m.name, text: receipt.problem }]));
  return { result: { ok: true, item: { machine_id: machine.machine_id, container_writable: supportsFeature(machine, "container_settings"), repository_writable: supportsFeature(machine, "repository_settings"), user_values: settings?.values ?? [], user_problems, changes, pulls } }, writes: [] };
};

export const ndfSettingChangeHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "ndf_setting_changes.get": getHandler,
  "ndf_setting_changes.create": createHandler(deps),
  "ndf_setting_changes.withdraw": withdrawHandler,
  "ndf_setting_pulls.create": pullCreateHandler(deps),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

// 渡すか取り消す変更か、まだ受け取っていないユーザーの設定があるか。読めなければ無いものとする（次のハートビートで知らせる）
export async function hasNdfSettingChanges(db: Db, machine: Owned, nowMs: number): Promise<boolean> {
  try {
    const [changes, pulls, settings, receipt] = await Promise.all([dueChanges(db, machine, nowMs), duePulls(db, machine, nowMs), readUserSettings(db, machine.user_id), readReceipt(db, machine.machine_id)]);
    return changes.length > 0 || pulls.length > 0 || (settings !== null && (receipt?.settings_version ?? 0) < settings.version);
  } catch {
    return false;
  }
}

// ユーザーの設定の全体と、渡す変更。渡した変更は handed にして、取り下げを止める。並んだ取り下げに負けた変更は渡さない。
// 無くなったコンテナの変更は取り消す。別のコンテナへは移さない
export async function ndfSettingsForMachine(db: Db, machine: Owned, nowMs: number): Promise<Pick<NdfSettingsResponse, "user" | "changes" | "repositories">> {
  const settings = await readUserSettings(db, machine.user_id);
  const changes: MachineNdfChange[] = [];
  for (const { row, gone } of (await dueChanges(db, machine, nowMs)).slice(0, NDF_CHANGE_BATCH_MAX)) {
    if (gone) {
      await writeAtomically(db, [closed(row, { state: "withdrawn" }, nowMs, "fail")]);
      continue;
    }
    if (row.state === "pending" && !(await writeAtomically(db, [patched(row, { state: "handed" }, nowMs, "fail")])).ok) continue;
    const { change_id, place, key, value, expected } = row;
    changes.push({ change_id, ...(place === undefined ? {} : { place }), key, value, expected });
  }
  const repositories = await pullsForMachine(db, machine, nowMs);
  return { user: settings === null ? null : { version: settings.version, values: settings.values }, changes, ...(repositories === null ? {} : { repositories }) };
}

// 変更の結果と、ユーザーの設定を受け取った結果を残す。渡していないか、もう結果を受けた変更は closed
export async function ndfSettingResultsCreate(db: Db, machine: Pick<Owned, "machine_id" | "user_id">, request: NdfSettingResultsRequest, nowMs: number): Promise<("recorded" | "closed")[]> {
  const { user } = request;
  const before = user === undefined ? null : await readReceipt(db, machine.machine_id);
  // 同じ結果の知らせ直しでは、反映した時刻（reported_at）を進めない。進めると、画面が読み直すまで反映済みの変更を反映前に戻す（#967）
  if (user !== undefined && !(before?.settings_version === user.version && before.problem === user.problem)) {
    const item = rowToCreate(ndfUserReceiptCodec, { version: 1, machine_id: machine.machine_id, settings_version: user.version, problem: user.problem, reported_at: new Date(nowMs).toISOString() });
    await writeAtomically(db, [{ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY }]);
  }
  await pullResultsCreate(db, machine.machine_id, request.pulls ?? [], nowMs);
  const rows = request.results.length === 0 ? [] : await readMachineChanges(db, machine.machine_id);
  const results: ("recorded" | "closed")[] = [];
  for (const { change_id, state, current, text } of request.results) {
    const row = rows.find((r) => r.change_id === change_id);
    const recorded = row?.state === "handed" && (await writeAtomically(db, [closed(row, { state, current, text }, nowMs, "fail")])).ok;
    results.push(recorded ? "recorded" : "closed");
  }
  return results;
}
