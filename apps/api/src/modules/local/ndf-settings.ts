import type { NdfSettingReportRequest } from "@nd-factory/contracts/machine-endpoint";
import {
  isSessionContainer,
  type MachineRow,
  NDF_PC_PLACE,
  type NdfSettingDefinition,
  type NdfSettingRule,
  type NdfSettingValue,
  ndfSchemaCodec,
  ndfSchemaKey,
  type NdfSchemaRow,
  ndfValuesCodec,
  ndfValuesKey,
  type NdfValuesRow,
  ndfViewCodec,
  ndfViewKey,
  type NdfViewRow,
  type NdfWritableScope,
  type PlaceEntry,
  type SessionContainerRow,
  sessionContainerCodec,
  sessionContainerKey,
  type SessionContainerState,
} from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import { putIfAbsent, rowToCreate, type TransactItem, writeOne } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { isNdfSettingOpen, type NdfSettingRefusal, ndfSettingRefusal } from "@nd-factory/core/ndf-setting";
import { readOwnerMachines } from "../machines/rows.ts";
import { load } from "../projects/rows.ts";
import type { LocalDeps } from "./index.ts";
import { ANY } from "./rows.ts";
import { EMPTY_LIST, readsOwnLocal } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";

// ndf設定（#752。detail/ndf-settings.md）。nd ランタイムが読んだ NDF の値と定義を残し、持ち主に返す。効いている値と決めたスコープは NDF の答えのままで、ここでは計算しない

// 最後に届いてから残す長さ（秒）
const RETENTION_SECONDS = 30 * 86_400;
// 見ているとみなす長さ（ミリ秒）。フロントは 30 秒ごとに読み直すので、1 回抜けても切らさない
const VIEW_WINDOW_MS = 75_000;
// 見ている場所の行の期限（秒）。見ているとみなす長さを過ぎた行は使わない
const VIEW_TTL_SECONDS = 3_600;
// 見ている場所の行を書き直さない間隔（ミリ秒）。フロントの読み直しのたびに書かない
const VIEW_MIN_GAP = 10_000;

const overwrite = (item: ReturnType<typeof rowToCreate>): TransactItem => ({ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY });
export const readValues = async (db: Db, machineId: string, place: string): Promise<NdfValuesRow | null> => (await load<NdfValuesRow>(db, ndfValuesCodec, ndfValuesKey({ machine_id: machineId, place }), "local"))?.row ?? null;
const readSchema = async (db: Db, machineId: string, digest: string): Promise<NdfSchemaRow | null> => (await load<NdfSchemaRow>(db, ndfSchemaCodec, ndfSchemaKey({ machine_id: machineId, digest }), "local"))?.row ?? null;
const readView = async (db: Db, machineId: string): Promise<NdfViewRow | null> => (await load<NdfViewRow>(db, ndfViewCodec, ndfViewKey({ machine_id: machineId }), "local"))?.row ?? null;

// その場所の、最後に届いた定義。値が期限を過ぎたか、定義がまだ届いていなければ null
export async function readDefinitions(db: Db, machineId: string, place: string, nowMs: number): Promise<readonly NdfSettingDefinition[] | null> {
  const values = await readValues(db, machineId, place);
  if (values === null || values.expire_at * 1000 <= nowMs || values.definitions_digest === null) return null;
  return (await readSchema(db, machineId, values.definitions_digest))?.definitions ?? null;
}

export type NdfWriteRefusal = NdfSettingRefusal | "runtime_outdated";

/** 値を書けない理由。書けるかを知らせない前の nd ランタイムの定義で、更新すれば書けうるキーなら runtime_outdated。書いてよければ null */
export function ndfWriteRefusal(definition: NdfSettingDefinition | undefined, scope: NdfWritableScope, value: string | null): NdfWriteRefusal | null {
  if (definition !== undefined && definition.settable === undefined && isNdfSettingOpen({ ...definition, settable: true }, scope)) return "runtime_outdated";
  return ndfSettingRefusal(definition, scope, value);
}

// その場所の、最後に届いた値。期限を過ぎたか、まだ届いていなければ空
export async function readSettingValues(db: Db, machineId: string, place: string, nowMs: number): Promise<readonly NdfSettingValue[]> {
  const row = await readValues(db, machineId, place);
  return row === null || row.expire_at * 1000 <= nowMs ? [] : row.values;
}

// ---- フロント（ndf_settings.list） ----

// 見ている場所を残す。場所を変えたか、しばらく見ていなかったときは、nd ランタイムに知らせて待たずに読ませる。
// 書けないときも、読み出しの応答は変えない
export async function markViewed(deps: LocalDeps, db: Db, ownerId: Id<"usr">, machineId: string, place: string, nowMs: number): Promise<void> {
  try {
    const view = await readView(db, machineId);
    const age = view?.place === place ? nowMs - Date.parse(view.viewed_at) : Number.POSITIVE_INFINITY;
    if (age < VIEW_MIN_GAP) return;
    await writeOne(db, overwrite(rowToCreate(ndfViewCodec, { version: 1, machine_id: machineId, place, viewed_at: new Date(nowMs).toISOString(), expire_at: Math.floor(nowMs / 1000) + VIEW_TTL_SECONDS })));
    if (age > VIEW_WINDOW_MS) await wakeMachines(deps, db, ownerId, { type: "settings", machineId });
  } catch (error) {
    deps.log?.warn("ndf設定で見ている場所を書けない", { error: error instanceof Error ? error.name : "unknown" });
  }
}

// 自分の 1 台の所有PC の、見る場所 1 つの値。ほかの人のマシンと、まだ届いていない場所は空
export function ndfSettingsListHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const { machine_id: wanted, place } = raw as { readonly machine_id: string; readonly place: string };
    const { principal } = ctx;
    if (!readsOwnLocal(principal)) return EMPTY_LIST;
    const machine = (await readOwnerMachines(ctx.db, principal.userId)).find((m) => m.state !== "deleted" && m.machine_id === wanted);
    if (machine === undefined) return EMPTY_LIST;
    const nowMs = ctx.clock.epochMs();
    if (isSelf(principal)) await markViewed(deps, ctx.db, principal.userId, machine.machine_id, place, nowMs);
    const row = await readValues(ctx.db, machine.machine_id, place);
    if (row === null || row.expire_at * 1000 <= nowMs) return EMPTY_LIST;
    const schema = row.definitions_digest === null ? null : await readSchema(ctx.db, machine.machine_id, row.definitions_digest);
    const { machine_id, ndf_version, problem, values, unknown, undelivered, rest, read_at, received_at } = row;
    return { result: { ok: true, items: [{ machine_id, place, ndf_version, definitions: schema?.definitions ?? null, problem, values, unknown, ...(undelivered === undefined ? {} : { undelivered }), ...(rest === undefined ? {} : { rest }), read_at, received_at }], next_cursor: null }, writes: [] };
  };
}

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

type Reporter = Pick<MachineRow, "machine_id" | "places" | "places_partial">;

// 持ち主が今見ている場所。見ていなければ null
export async function ndfSettingsViewed(db: Db, machineId: string, nowMs: number): Promise<string | null> {
  const view = await readView(db, machineId);
  return view !== null && nowMs - Date.parse(view.viewed_at) <= VIEW_WINDOW_MS ? view.place : null;
}

// コンテナの今の状態。削除したセッションと、マシンが知らせていない開発コンテナは null。知らせた置き場が全部ではなければ、載っていない開発コンテナは unknown
async function containerStateOf(db: Db, machine: Reporter, place: string): Promise<PlaceEntry["state"] | SessionContainerState | "unknown" | null> {
  if (!isSessionContainer(place)) return machine.places?.find((p) => p.container_id === place)?.state ?? (machine.places_partial === true ? "unknown" : null);
  return (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machine.machine_id, session_id: place }), "local"))?.row.state ?? null;
}

const isUnsafe = (value: unknown): boolean => typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER;

// DynamoDB の文書のクライアントは、安全な整数の範囲を超える数を書けない。NDF は上限なしを倍精度の最大値で表すので、超える範囲の語は外す（#916）。
// 選択肢に超える数があれば、外すと選べる値が変わるので、rule ごと外して変えられないキーにする
function storableDefinition(definition: NdfSettingDefinition): NdfSettingDefinition {
  const { rule, ...rest } = definition;
  if (rule === undefined || rule.enum?.some(isUnsafe) === true) return rest;
  return { ...rest, rule: Object.fromEntries(Object.entries(rule).filter(([, value]) => !isUnsafe(value))) as NdfSettingRule };
}

// 届いた読み取りで、場所の行を丸ごと上書きする。定義の行は、本体が届いたときだけ書く。
// 定義を持っていないか、期限の半分を過ぎたら本体を求める（使われている定義を、期限で消さない）
export async function ndfSettingReportsCreate(db: Db, machine: Reporter, request: NdfSettingReportRequest, nowMs: number): Promise<{ result: "recorded" | "closed"; definitions_wanted: boolean }> {
  const { reading, definitions } = request;
  const { machine_id: machineId } = machine;
  // このマシンに無い場所の値は残さない
  if (reading.place !== NDF_PC_PLACE && (await containerStateOf(db, machine, reading.place)) === null) return { result: "closed", definitions_wanted: false };
  const expire_at = Math.floor(nowMs / 1000) + RETENTION_SECONDS;
  const digest = reading.definitions_digest;
  if (digest !== null && definitions !== undefined) await writeOne(db, overwrite(rowToCreate(ndfSchemaCodec, { version: 1, machine_id: machineId, digest, definitions: definitions.map(storableDefinition), expire_at })));
  await writeOne(db, overwrite(rowToCreate(ndfValuesCodec, { version: 1, machine_id: machineId, ...reading, received_at: new Date(nowMs).toISOString(), expire_at })));
  if (digest === null || definitions !== undefined) return { result: "recorded", definitions_wanted: false };
  const schema = await readSchema(db, machineId, digest);
  return { result: "recorded", definitions_wanted: schema === null || schema.expire_at - nowMs / 1000 < RETENTION_SECONDS / 2 };
}
