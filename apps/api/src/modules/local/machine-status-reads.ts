import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { MACHINE_STATUS_READS_MAX, type MachineStatus, type MachineStatusReading, STATUS_ROLES } from "@nd-factory/contracts/machine-status";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { MACHINE_STATUS_READ_PREFIX, machineStatusReadCodec, machineStatusReadKey, type MachineStatusReadRow } from "@nd-factory/contracts/rows/local/machine-status-reads";
import { idempotencyPrincipalKey, type Principal } from "@nd-factory/core/auth";
import { cond, putIfAbsent, rowToCreate, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { supportsFeature } from "../machines/features.ts";
import { stateOf } from "../machines/limits.ts";
import { load, loadAll } from "../projects/rows.ts";
import { whenFlagOn } from "../saas/index.ts";
import { containerVisibility, type ContainerVisibility } from "./consultations.ts";
import type { LocalDeps } from "./deps.ts";
import { ownMachine } from "./inputs.ts";
import { isExpired } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// API と MCP から、所有PC の測定 1 回分を頼み、受付の ID で読み直す操作（docs/nd-factory/detail/machine-status.md の「1 回分を読む」）。
// nd ランタイムはセッションごとの値を渡し、委任に見せないセッションの除外と合計は、読み直すたびにここで行う

/** 受付と結果を残す長さ（秒） */
const READ_TTL_SECONDS = 600;
const OPERATION = "machine_status.read";

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");

/** 頼んだ主体。冪等の鍵の主体は委任を本人と分けないので、委任だけはその ID にする */
const requesterOf = (principal: Principal): string => (principal.kind === "delegation" ? principal.delegationId : idempotencyPrincipalKey(principal, OPERATION));

type Session = NonNullable<MachineStatus["sessions"]>[number];
type RoleCount = { readonly ai: number; readonly processes: number };

const sumOf = (counts: readonly RoleCount[]): RoleCount => ({ ai: counts.reduce((sum, { ai }) => sum + ai, 0), processes: counts.reduce((sum, { processes }) => sum + processes, 0) });

/** 役ごとの数の合計。動いているセッションを 1 つも数えられなければ null */
function rolesOf(sessions: readonly Session[], hasRemaining: boolean): MachineStatusReading["roles"] {
  const running = sessions.filter((session) => session.running);
  const counted = running.flatMap(({ roles }) => (roles == null ? [] : [roles]));
  if (running.length > 0 && counted.length === 0) return null;
  const counts = Object.fromEntries(STATUS_ROLES.map((role) => [role, sumOf(counted.map((roles) => roles[role]))])) as NonNullable<Session["roles"]>;
  return { counts, total: sumOf(Object.values(counts)), complete: counted.length === running.length && !hasRemaining };
}

/** 測った値から、見せないセッションの分を除いて合計する。除いたことは残さない */
function readingOf(status: MachineStatus, visibility: ContainerVisibility): MachineStatusReading {
  const { next_after_seconds: _next, other_containers: other, sessions: all, sessions_remaining: remaining, docker, ...machine } = status;
  const sessions = all?.filter(({ session_id }) => visibility.shows(session_id)) ?? null;
  // 載せきれなかったセッションは ID が無く、見分けられない
  const hasRemaining = remaining !== undefined && visibility.unknown;
  const running = sessions?.filter((session) => session.running) ?? [];
  const attached = sessions?.reduce((sum, session) => sum + session.attached_containers, 0) ?? 0;
  // Docker の仮想マシンの値は、動いているセッションの中から読む。見えるセッションから読めないのに値を出すと、隠したセッションがあると分かる
  const isDockerRead = running.some(({ roles }) => roles != null);
  return {
    ...machine,
    ...(docker === undefined ? {} : { docker: isDockerRead ? docker : { memory: null, swap: null } }),
    containers:
      other === null || sessions === null
        ? null
        : {
            sessions: { running: running.length, stopped: sessions.length - running.length },
            nd_factory: other.nd_factory - (visibility.unknown ? 0 : (other.foreign_sessions ?? 0)) + attached,
            others: other.others,
          },
    roles: sessions === null ? null : rolesOf(sessions, hasRemaining),
    comparisons: sessions?.flatMap(({ session_id, comparisons = [] }) => comparisons.map((comparison) => ({ session_id, ...comparison }))) ?? null,
    sessions: sessions?.map(({ comparisons: _comparisons, ...session }) => session) ?? null,
    ...(hasRemaining ? { sessions_remaining: remaining } : {}),
  };
}

const shown = ({ machine_id, read_id, expire_at }: Pick<MachineStatusReadRow, "machine_id" | "read_id" | "expire_at">, status: MachineStatusReading | null): HandlerOutput => ({
  result: { ok: true, item: { machine_id, read_id, expires_at: new Date(expire_at * 1000).toISOString(), status } },
  writes: [],
});

/** 期限の内の受付。TTL が消す前の行も、期限を過ぎたら無いものとする */
async function liveRead(db: Db, machineId: string, readId: string, nowMs: number): Promise<MachineStatusReadRow | null> {
  const row = (await load<MachineStatusReadRow>(db, machineStatusReadCodec, machineStatusReadKey({ machine_id: machineId, read_id: readId }), "local"))?.row;
  return row === undefined || isExpired(row.expire_at, nowMs) ? null : row;
}

/** 測るよう頼み、受付の ID を返す */
async function ask(deps: LocalDeps, ctx: HandlerContext, machine: MachineRow): Promise<HandlerOutput> {
  const nowMs = ctx.clock.epochMs();
  if (stateOf(machine, nowMs) !== "online" || machine.paused === true) return refuse(409, "machine_offline");
  if (!supportsFeature(machine, "machine_status_read")) return refuse(409, "runtime_outdated");
  const row = { version: 1, machine_id: machine.machine_id, read_id: newIdempotencyKey(ctx.clock), requester: requesterOf(ctx.principal), asked_at: ctx.clock.iso(), status: null, expire_at: Math.floor(nowMs / 1000) + READ_TTL_SECONDS };
  if (!(await writeAtomically(ctx.db, [putIfAbsent({ table: "local", item: rowToCreate(machineStatusReadCodec, row), onConflict: "fail" })])).ok) throw new Error("測る頼みの書き込みが外れた");
  await wakeMachines(deps, ctx.db, machine.user_id as Id<"usr">, { type: "wake", machineId: machine.machine_id });
  return shown(row, null);
}

const readHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const { machine_id, read_id } = raw as { readonly machine_id: string; readonly read_id?: string };
    const machine = await ownMachine(ctx, machine_id);
    if (machine === null) return NOT_FOUND;
    if (read_id === undefined) return await ask(deps, ctx, machine);
    const row = await liveRead(ctx.db, machine.machine_id, read_id, ctx.clock.epochMs());
    if (row === null || row.requester !== requesterOf(ctx.principal)) return NOT_FOUND;
    return shown(row, row.status === null ? null : readingOf(row.status, await containerVisibility(ctx)));
  };

export const machineStatusReadHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  [OPERATION]: whenFlagOn(deps.flags ?? { isOn: async () => false }, "status_panel", readHandler(deps)),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** まだ結果を受けていない受付の ID */
export async function machineStatusWanted(db: Db, machineId: string, nowMs: number): Promise<string[]> {
  const rows = await loadAll<MachineStatusReadRow>(db, machineStatusReadCodec, `MACHINE#${machineId}`, MACHINE_STATUS_READ_PREFIX, "local");
  return rows
    .filter(({ row }) => row.status === null && !isExpired(row.expire_at, nowMs))
    .map(({ row }) => row.read_id)
    .slice(0, MACHINE_STATUS_READS_MAX);
}

/** 測った結果を、頼まれた受付に書く。期限の過ぎた受付と、もう結果のある受付の分は捨てる */
export async function machineStatusResult(db: Db, machineId: string, { read_ids, status }: NonNullable<HeartbeatRequest["machine_status_result"]>, nowMs: number): Promise<void> {
  for (const readId of new Set(read_ids)) {
    const row = await liveRead(db, machineId, readId, nowMs);
    if (row === null || row.status !== null) continue;
    await writeAtomically(db, [
      {
        table: "local",
        op: "update",
        key: machineStatusReadKey(row),
        update: [{ kind: "set", path: "status", value: status }, { kind: "increment", path: "version", by: 1 }],
        condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
        onConflict: "fail",
      },
    ]);
  }
}
