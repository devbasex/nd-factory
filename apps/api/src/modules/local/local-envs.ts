import { LOCAL_ENVS_MAX, type LocalEnvAsk, type LocalEnvReport } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { LOCAL_ENV_PREFIX, localEnvCodec, localEnvKey, type LocalEnvRequestKind, type LocalEnvRow, localEnvStatus } from "@nd-factory/contracts/rows/local/local-envs";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { parseId } from "@nd-factory/core/ids";
import { supportsFeature } from "../machines/features.ts";
import { stateOf } from "../machines/limits.ts";
import { isResting } from "../machines/machine-stops.ts";
import { readOwnerMachines } from "../machines/rows.ts";
import { load, loadAll } from "../projects/rows.ts";
import { whenFlagOn } from "../saas/index.ts";
import { allowedProject } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownerMachine } from "./inputs.ts";
import { EMPTY_LIST, readsOwnLocal } from "./visibility.ts";

// ローカル検証環境の操作（docs/nd-factory/local-environment.md）。状態は、所有PC の nd ランタイムが知らせた写しの行を返す。
// 動かす・serve を始める・止める・消すは、行に頼みを残すだけで、コンテナには触れない

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const OFFLINE = refuse(409, "machine_offline");
const RESTING = refuse(409, "machine_stopped");
const OUTDATED = refuse(409, "runtime_outdated");
const NOT_RUNNING = refuse(409, "local_env_not_running");
const REMOVING = refuse(409, "local_env_removing");

type Target = { readonly machine_id: string; readonly project_id: string };
type Opened = { readonly machine: MachineRow; readonly row: LocalEnvRow };

const readLocalEnvs = async (db: Db, machineId: string): Promise<LocalEnvRow[]> => (await loadAll<LocalEnvRow>(db, localEnvCodec, `MACHINE#${machineId}`, LOCAL_ENV_PREFIX, "local")).map(({ row }) => row);

/** 応答の行。写しの列だけを取り出し、合言葉を載せない。届いた番号は、開ける人（本人のログイン）にだけ見せる */
const shownOf = (row: LocalEnvRow, isOpener: boolean) => ({ machine_id: row.machine_id, project_id: row.project_id, ...localEnvStatus.strip().parse(row), ...(isOpener && row.opened_number !== undefined ? { opened_number: row.opened_number } : {}), requested: row.request?.kind ?? null, reported_at: row.reported_at });

const listHandler: Handler = async (raw, ctx) => {
  const item = raw as Partial<Target>;
  const { principal } = ctx;
  if (!readsOwnLocal(principal)) return EMPTY_LIST;
  const machines = (await readOwnerMachines(ctx.db, principal.userId)).filter(({ state, machine_id }) => state !== "deleted" && (item.machine_id === undefined || machine_id === item.machine_id));
  const rows = (await Promise.all(machines.map(({ machine_id }) => readLocalEnvs(ctx.db, machine_id)))).flat();
  // 委任には、範囲に選んでいないプロジェクトの検証環境が在ることも見せない
  const inScope = ({ project_id }: LocalEnvRow): boolean => principal.kind !== "delegation" || principal.scope.projectIds.some((id) => id === project_id);
  const items = rows.filter((row) => inScope(row) && (item.project_id === undefined || row.project_id === item.project_id)).map((row) => shownOf(row, principal.kind === "human"));
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
};

/** 持ち主本人の検証環境。ほかの人のものは、無いものと同じに断る。所有PC とつながっていなければ、どの操作も受けない */
async function openedBy(ctx: HandlerContext, item: Target): Promise<Opened | HandlerOutput> {
  const machine = await ownerMachine(ctx, item.machine_id);
  const projectId = parseId("prj", item.project_id);
  if (machine === null || projectId === null) return NOT_FOUND;
  const row = (await load<LocalEnvRow>(ctx.db, localEnvCodec, localEnvKey({ machine_id: machine.machine_id, project_id: projectId }), "local"))?.row;
  if (row === undefined) return NOT_FOUND;
  return stateOf(machine, ctx.clock.epochMs()) !== "online" || machine.paused === true ? OFFLINE : { machine, row };
}

/** 持ち主が今もプロジェクトを使えるか。席を外れた後は、残った検証環境を止めるか消すことだけができる */
async function refusedProject(ctx: HandlerContext, { machine, row }: Opened): Promise<HandlerOutput | null> {
  const allowed = await allowedProject(ctx.db, machine, row.project_id);
  return "reason" in allowed ? refuse(allowed.status, allowed.reason) : null;
}

const openHandler: Handler = async (raw, ctx) => {
  // 合言葉は本人のログインだけに渡す。委任とミッションの証明は認可が先に断るが、印を外しても漏れないよう、ここでも確かめる
  if (ctx.principal.kind !== "human") return NOT_FOUND;
  const opened = await openedBy(ctx, raw as Target);
  if ("result" in opened) return opened;
  const refused = await refusedProject(ctx, opened);
  if (refused !== null) return refused;
  const { machine_id, project_id, state, urls, gate_key } = opened.row;
  if (state !== "running" || gate_key === null) return NOT_RUNNING;
  return { result: { ok: true, item: { machine_id, project_id, urls, gate_key } }, writes: [] };
};

const requestWrite = (row: LocalEnvRow, kind: LocalEnvRequestKind, now: string): TransactItem => ({
  table: "local",
  op: "update",
  key: localEnvKey(row),
  update: [{ kind: "set", path: "request", value: { kind, requested_at: now } }, { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.eq("version", row.version), cond.eq("incarnation", row.incarnation)),
  onConflict: "rebuild",
});

/** 頼みがもう済んでいるか。消す頼みは、行が無くなるまで済まない */
const DONE: Readonly<Record<LocalEnvRequestKind, (row: LocalEnvRow) => boolean>> = {
  start: ({ state }) => state === "running" || state === "preparing",
  stop: ({ state }) => state === "stopped",
  remove: () => false,
  serve: ({ urls }) => urls.tailnet !== null,
};
/** 持ち主が使えなくなったプロジェクトでは、断り、渡さない頼みか。残った検証環境を止めることと消すことは、いつでも受ける */
const NEEDS_PROJECT: Readonly<Record<LocalEnvRequestKind, boolean>> = { start: true, stop: false, remove: false, serve: true };

/** 今の PC と行では受けない頼みの、断り。受けるなら null。消す頼みの後は、ほかの頼みを受けない。頼みを受け取れない版の PC には残さない（残しても渡らない。開くのは写しの行だけで足りるので、どの版でも受ける）。休ませている PC には、動かす頼みを残さない（残すと、戻した後に動き出す） */
function refusedRequest({ machine, row }: Opened, kind: LocalEnvRequestKind): HandlerOutput | null {
  if (!supportsFeature(machine, kind === "serve" ? "local_environment_serve" : "local_environment")) return OUTDATED;
  if (kind === "start" && isResting(machine)) return RESTING;
  const waiting = row.request?.kind ?? null;
  if (waiting === "remove" && kind !== "remove") return REMOVING;
  // 止める頼みか動かす頼みが待っていれば、これから止まるか起こし直すので、serve を受けない
  const canServe = row.state === "running" && (waiting === null || waiting === "serve");
  return kind === "serve" && !canServe ? NOT_RUNNING : null;
}

/** 頼みを行に残す。同じ頼みが待っているか、もう済んでいれば書かない */
const requestHandler =
  (kind: LocalEnvRequestKind): Handler =>
  async (raw, ctx) => {
    const opened = await openedBy(ctx, raw as Target);
    if ("result" in opened) return opened;
    const refused = (NEEDS_PROJECT[kind] ? await refusedProject(ctx, opened) : null) ?? refusedRequest(opened, kind);
    if (refused !== null) return refused;
    const { row } = opened;
    const waiting = row.request?.kind ?? null;
    // 動いている検証環境を動かす頼みでは、待っている serve の頼みを消さない
    const isFree = waiting === null || (kind === "start" && waiting === "serve");
    const isSettled = waiting === kind || (isFree && DONE[kind](row));
    return {
      result: { ok: true, item: { machine_id: row.machine_id, project_id: row.project_id, requested: isSettled && waiting !== kind ? null : kind } },
      writes: isSettled ? [] : [requestWrite(row, kind, ctx.clock.iso())],
    };
  };

export const localEnvHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => {
  const flags = deps.flags ?? { isOn: async () => false };
  const whenOn = (handler: Handler): Handler => whenFlagOn(flags, "local_environment", handler);
  return {
    "local_envs.list": whenOn(listHandler),
    "local_envs.open": whenOn(openHandler),
    "local_envs.start": whenOn(requestHandler("start")),
    "local_envs.stop": whenOn(requestHandler("stop")),
    "local_envs.serve": whenOn(whenFlagOn(flags, "local_environment.serve", requestHandler("serve"))),
    "local_envs.remove": whenOn(requestHandler("remove")),
  };
};

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

type EnvMachine = Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids">;

const isUsable = async (db: Db, machine: EnvMachine, projectId: string): Promise<boolean> => !("reason" in (await allowedProject(db, machine, projectId)));

/** 届いた状態の書き込み。頼みの列には触れないので、同時に残された頼みを消さない */
function reportWrite(machine: EnvMachine, row: LocalEnvRow | undefined, project_id: LocalEnvRow["project_id"], env: NonNullable<LocalEnvReport["env"]>, now: string): TransactItem {
  const shown = { ...env, gate_key: env.state === "running" ? env.gate_key : null, reported_at: now };
  // 省ける項目は、届かなければ前の値を残さない
  const omitted = (["last_used_at", "storage_shortage_mb", "refused", "waiting", "opened_number", "tailnet_unavailable"] as const).filter((path) => row?.[path] !== undefined && env[path] === undefined);
  if (row === undefined) return putIfAbsent({ table: "local", item: rowToCreate(localEnvCodec, { version: 1, machine_id: machine.machine_id, project_id, ...shown, request: null }), onConflict: "fail" });
  return {
    table: "local",
    op: "update",
    key: localEnvKey(row),
    update: [...Object.entries(shown).map(([path, value]) => ({ kind: "set" as const, path, value })), ...omitted.map((path) => ({ kind: "remove" as const, path })), { kind: "increment", path: "version", by: 1 }],
    condition: cond.eq("incarnation", row.incarnation),
    onConflict: "fail",
  };
}

/** 済んだか捨てる頼みを、行から消す。読んだ後に別の頼みに代わっていれば、条件に外れて残る */
async function clearRequest(db: Db, row: LocalEnvRow, { kind, requested_at }: Pick<LocalEnvAsk, "kind" | "requested_at">): Promise<void> {
  const isSame = cond.and(cond.eq("incarnation", row.incarnation), cond.eq("request.kind", kind), cond.eq("request.requested_at", requested_at));
  await writeAtomically(db, [{ table: "local", op: "update", key: localEnvKey(row), update: [{ kind: "set", path: "request", value: null }, { kind: "increment", path: "version", by: 1 }], condition: isSame, onConflict: "fail" }]);
}

/**
 * ハートビートで届いた状態を行に書き、済んだ頼みを消す。書くのは、要求を送ったマシンの行だけである。
 * 持ち主が使えないプロジェクトでは、行を作らず、動いている状態も書かない。残った検証環境を止めて消せるよう、今ある行の止まった知らせと消し終えた知らせだけを受ける
 */
export async function localEnvsHeartbeat(db: Db, machine: EnvMachine, reports: readonly LocalEnvReport[], results: readonly LocalEnvAsk[], nowMs: number): Promise<void> {
  if (reports.length === 0 && results.length === 0) return;
  const rows = new Map((await readLocalEnvs(db, machine.machine_id)).map((row) => [row.project_id, row]));
  for (const { project_id, env } of reports) {
    const row = rows.get(project_id);
    if (env === null) {
      if (row !== undefined) await writeAtomically(db, [{ table: "local", op: "delete", key: localEnvKey(row), condition: cond.eq("incarnation", row.incarnation), onConflict: "fail" }]);
      continue;
    }
    const isHalted = row !== undefined && (env.state === "stopped" || env.state === "failed");
    if (isHalted || (await isUsable(db, machine, project_id))) await writeAtomically(db, [reportWrite(machine, row, project_id, env, new Date(nowMs).toISOString())]);
  }
  for (const { project_id, kind, requested_at } of results) {
    const row = rows.get(project_id);
    if (row?.request?.kind !== kind || row.request.requested_at !== requested_at) continue;
    await clearRequest(db, row, { kind, requested_at });
  }
}

/** PC を休ませる前に残っていた動かす頼みを捨てる。戻した後に、忘れた頃に動き出さないためである。このハートビートより後の頼みは、戻した後に頼んだものなので残す */
export async function localEnvStartsDropped(db: Db, machineId: string, nowMs: number): Promise<void> {
  for (const row of await readLocalEnvs(db, machineId)) if (row.request?.kind === "start" && Date.parse(row.request.requested_at) < nowMs) await clearRequest(db, row, row.request);
}

/** まだ結果を受けていない頼み。頼んだ後にプロジェクトを使えなくなったら、動かす頼みと serve の頼みは渡さない。serve の頼みは、`canServe` が偽なら（頼んだ後に運用のトグルが Off になったか、扱えない版に戻った）渡さない */
export async function localEnvsWanted(db: Db, machine: EnvMachine, canServe: () => Promise<boolean>): Promise<LocalEnvAsk[]> {
  const asks = (await readLocalEnvs(db, machine.machine_id)).flatMap(({ project_id, request }) => (request === null ? [] : [{ project_id, ...request }]));
  const isGiven = await Promise.all(asks.map(async ({ kind, project_id }) => (!NEEDS_PROJECT[kind] || (await isUsable(db, machine, project_id))) && (kind !== "serve" || (await canServe()))));
  return asks.filter((_, index) => isGiven[index]).slice(0, LOCAL_ENVS_MAX);
}
