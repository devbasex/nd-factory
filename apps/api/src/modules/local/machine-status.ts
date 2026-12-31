import { MACHINE_STATUS_LINKS_MAX, type MachineStatusInstruction } from "@nd-factory/contracts/machine-endpoint";
import { MACHINE_STATUS_LINK_PREFIX, machineStatusLinkCodec, machineStatusLinkKey, type MachineStatusLinkRow } from "@nd-factory/contracts/rows/local/machine-status-links";
import { putIfAbsent, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { supportsFeature } from "../machines/features.ts";
import { stateOf } from "../machines/limits.ts";
import { loadAll } from "../projects/rows.ts";
import { whenFlagOn } from "../saas/index.ts";
import type { LocalDeps } from "./deps.ts";
import { claimRuntimeTicket, closeRelayRows, type EditorAccess, isAwaitingRuntime, issueBrowserTicket, linkRowExpiry } from "./editors.ts";
import { ownerMachine } from "./inputs.ts";
import { wakeMachines } from "./wake.ts";

// 「ステータス」パネルのための中継（docs/nd-factory/detail/machine-status.md）を開く・切る操作と、nd ランタイムへのチケットの受け渡し。
// チケットと中継はセッションのエディターと同じものを使い、行だけを分ける。測った値は中継だけを通り、ここには届かない

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");

const readLinks = async (db: Db, machineId: string): Promise<MachineStatusLinkRow[]> =>
  (await loadAll<MachineStatusLinkRow>(db, machineStatusLinkCodec, `MACHINE#${machineId}`, MACHINE_STATUS_LINK_PREFIX, "local")).map(({ row }) => row);

/** マシンの、条件に合う「ステータス」パネルの中継を切り、行を消す。切った数を返す。投げない */
export const closeMachineStatusLinks = (access: EditorAccess | undefined, db: Db, machineId: string, match: (row: MachineStatusLinkRow) => boolean, log?: Logger): Promise<number> =>
  closeRelayRows(access, db, async () => (await readLinks(db, machineId)).filter(match), machineStatusLinkKey, "「ステータス」パネルの中継を切れない", log);

function openHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const { principal } = ctx;
    // 委任とミッションの証明は認可が先に断るが、印を外しても開かないよう、ここでも確かめる
    if (principal.kind !== "human") return NOT_FOUND;
    const machine = await ownerMachine(ctx, (raw as { readonly machine_id: string }).machine_id);
    if (machine === null) return NOT_FOUND;
    const access = deps.editors;
    if (access === undefined) return refuse(409, "editors_unavailable");
    if (stateOf(machine, ctx.clock.epochMs()) !== "online" || machine.paused === true) return refuse(409, "machine_offline");
    if (!supportsFeature(machine, "machine_status")) return refuse(409, "runtime_outdated");
    const link = await issueBrowserTicket(access, ctx.clock);
    const row: Omit<MachineStatusLinkRow, "incarnation" | "schema_version"> = {
      version: 1,
      machine_id: machine.machine_id,
      editor_id: link.editor_id,
      cognito_sub: principal.cognitoSub,
      login_session_id: principal.sessionId,
      runtime_ticket: "pending",
      created_at: ctx.clock.iso(),
      expire_at: linkRowExpiry(ctx.clock.epochMs()),
    };
    return {
      result: { ok: true, item: { machine_id: machine.machine_id, ...link } },
      writes: [putIfAbsent({ table: "local", item: rowToCreate(machineStatusLinkCodec, row), onConflict: "fail" })],
      // nd ランタイムを起こし、指示を読ませる（受け取りのときに nd ランタイムのチケットを作る）
      afterCommit: async () => {
        await wakeMachines(deps, ctx.db, principal.userId, { type: "session", machineId: machine.machine_id });
      },
    };
  };
}

function closeHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const { machine_id, editor_id } = raw as { readonly machine_id: string; readonly editor_id: string };
    const machine = ctx.principal.kind === "human" ? await ownerMachine(ctx, machine_id) : null;
    if (machine === null) return NOT_FOUND;
    await closeMachineStatusLinks(deps.editors, ctx.db, machine.machine_id, (row) => row.editor_id === editor_id, deps.log);
    return { result: { ok: true, item: { editor_id } }, writes: [] };
  };
}

export function machineStatusHandlers(deps: LocalDeps): Readonly<Record<string, Handler>> {
  const whenOn = (handler: Handler): Handler => whenFlagOn(deps.flags ?? { isOn: async () => false }, "status_panel", handler);
  return { "machine_status.open": whenOn(openHandler(deps)), "machine_status.close": whenOn(closeHandler(deps)) };
}

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** まだ nd ランタイムへチケットを渡していない中継があるか（ハートビートの応答で、指示を読ませる） */
export const hasPendingMachineStatuses = async (db: Db, machineId: string, nowMs: number): Promise<boolean> => (await readLinks(db, machineId)).some((row) => isAwaitingRuntime(row, nowMs));

/** まだ渡していない中継へ、nd ランタイム用のチケットを作って 1 回だけ渡す。ブラウザーのチケットが切れた中継は切る */
export async function machineStatusInstructions(access: EditorAccess | undefined, db: Db, machineId: string, nowMs: number, log?: Logger): Promise<MachineStatusInstruction[]> {
  if (access === undefined) return [];
  const pending = (await readLinks(db, machineId)).filter((row) => row.runtime_ticket === "pending");
  const usable = pending.filter((row) => isAwaitingRuntime(row, nowMs));
  const stale = new Set(pending.filter((row) => !usable.includes(row)).map((row) => row.editor_id));
  if (stale.size > 0) await closeMachineStatusLinks(access, db, machineId, (row) => stale.has(row.editor_id), log);
  const out: MachineStatusInstruction[] = [];
  for (const row of usable.slice(0, MACHINE_STATUS_LINKS_MAX)) {
    const ticket = await claimRuntimeTicket(access, db, row, machineStatusLinkKey(row), nowMs);
    if (ticket !== null) out.push({ editor_id: row.editor_id as Id<"edt">, relay_url: access.relayUrl, ticket });
  }
  return out;
}
