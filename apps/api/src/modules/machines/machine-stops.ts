import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow, MachineStopOrder } from "@nd-factory/contracts/rows/local";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { ownMachine } from "../local/inputs.ts";
import { wakeMachines } from "../local/wake.ts";
import { supportsFeature } from "./features.ts";
import type { MachineDeps } from "./index.ts";
import type { MachineListRow } from "./limits.ts";
import { machineWrite } from "./rows.ts";

// PC を休ませる・戻す操作（#1769。docs/nd-factory/pc-stop.md）。サーバーはマシンの行に指示（stop_wanted）を残し、PC から届いた印の写し（stop）を持つだけで、
// 止める・戻すのは PC の nd ランタイムが行う。正本は PC の印である

// 求めてからこの長さのあいだは、一覧の読み出しのたびにマシンを起こす（受け取りそこねを防ぐ。runtime-updates.ts と同じ形）
const WAKE_WINDOW_MS = 60_000;

type Stops = Pick<MachineRow, "stop" | "stop_wanted">;

/** 休ませているか、休ませる操作を PC がまだ受けていないか。真の間は、始める操作を断る（pc-stop.md の「自動では動き出さない」） */
export const isResting = ({ stop, stop_wanted }: Stops): boolean => stop_wanted?.order.kind === "rest" || (stop !== undefined && stop.mark.phase !== "starting");

/** machines.list の stop */
export const stopView = (row: MachineRow): MachineListRow["stop"] => ({
  supported: supportsFeature(row, "machine_stop"),
  mark: row.stop?.mark ?? null,
  progress: row.stop?.progress ?? null,
  wanted: row.stop_wanted?.order.kind ?? null,
});

/** 委任に見せないセッション（I36）の ID を、一覧の行の印と進みから除く */
export function withoutHidden(view: MachineListRow, hidden: ReadonlySet<string>): MachineListRow {
  const { mark, progress } = view.stop;
  if (hidden.size === 0 || mark === null) return view;
  return {
    ...view,
    stop: {
      ...view.stop,
      mark: { ...mark, sessions: mark.sessions.filter((id) => !hidden.has(id)), left: mark.left.filter((name) => ![...hidden].some((id) => name.includes(id))) },
      progress: progress === null ? null : { ...progress, sessions: progress.sessions.filter(({ session_id }) => !hidden.has(session_id)) },
    },
  };
}

/** ハートビートが届けた写しと受けた指示を、マシンの行に当てる列。印の無いハートビートは、休ませていないこと */
export function stopColumns(row: Stops, request: Pick<HeartbeatRequest, "stop" | "stop_progress" | "stop_taken">, nowIso: string): { readonly set: Record<string, unknown>; readonly remove: readonly string[] } {
  const taken = row.stop_wanted !== undefined && row.stop_wanted.order.order_id === request.stop_taken;
  return {
    set: request.stop === undefined ? {} : { stop: { mark: request.stop, progress: request.stop_progress ?? null, received_at: nowIso } },
    remove: [...(request.stop === undefined && row.stop !== undefined ? ["stop"] : []), ...(taken ? ["stop_wanted"] : [])],
  };
}

/** ハートビートの応答で渡す指示。PC がもう受けていれば無い */
export const stopOrderFor = ({ stop_wanted }: Stops, taken: string | undefined): MachineStopOrder | null => (stop_wanted === undefined || stop_wanted.order.order_id === taken ? null : stop_wanted.order);

/** 求めたばかりの操作がある自分のマシンを起こす（machines.list が読むたびに呼ぶ） */
export async function wakeStops(deps: MachineDeps, ctx: HandlerContext, rows: readonly MachineRow[]): Promise<void> {
  for (const { stop_wanted, user_id, machine_id } of rows) {
    if (stop_wanted === undefined || ctx.clock.epochMs() - Date.parse(stop_wanted.at) >= WAKE_WINDOW_MS) continue;
    await wakeMachines(deps, ctx.db, user_id as Id<"usr">, { type: "stop", machineId: machine_id });
  }
}

// 指示を残せるマシン。行の状態はオフラインを持たない（最後の受信の時刻から決める）ので、オフラインでも残し、つながったときに渡す。登録を待つ・止めたマシンは受けない
const reachable = ({ state }: MachineRow): boolean => state === "online";

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const accepted = (machine: MachineRow): HandlerOutput => ({ result: { ok: true, item: { machine_id: machine.machine_id } }, writes: [] });

// 指示を残し、確定したら PC を起こす
const ordered = (deps: MachineDeps, ctx: HandlerContext, machine: MachineRow, order: MachineStopOrder): HandlerOutput => ({
  ...accepted(machine),
  writes: machineWrite(machine, [{ kind: "set", path: "stop_wanted", value: { order, at: ctx.clock.iso() } }]),
  afterCommit: async () => {
    await wakeMachines(deps, ctx.db, machine.user_id as Id<"usr">, { type: "stop", machineId: machine.machine_id });
  },
});

/** 休ませる。force は今すぐ止める。PC に届いていなくても残し、つながったときに渡す。もう休ませ終えていれば何も書かない */
export function machineStopsHandler(deps: MachineDeps): Handler {
  return async (raw, ctx) => {
    const item = raw as { readonly machine_id: string; readonly force?: true };
    const machine = await ownMachine(ctx, item.machine_id);
    if (machine === null) return refuse(404, "not_found");
    if (!reachable(machine)) return refuse(409, "state_mismatch");
    if (!supportsFeature(machine, "machine_stop")) return refuse(409, "runtime_outdated");
    const force = item.force === true;
    const wanted = machine.stop_wanted?.order;
    if (wanted?.kind === "rest" && (wanted.force || !force)) return accepted(machine);
    const mark = machine.stop?.mark;
    if (wanted === undefined && mark?.phase === "stopped" && mark.left.length === 0) return accepted(machine);
    return ordered(deps, ctx, machine, { kind: "rest", order_id: newIdempotencyKey(ctx.clock), force });
  };
}

/** 戻す。休ませ終えていて、押したときに見えていた印の世代が、最後に届いた写しと同じときだけ受ける（PC がもう一度照らす） */
export function machineStartsHandler(deps: MachineDeps): Handler {
  return async (raw, ctx) => {
    const item = raw as { readonly machine_id: string; readonly generation: number };
    const machine = await ownMachine(ctx, item.machine_id);
    if (machine === null) return refuse(404, "not_found");
    if (!reachable(machine)) return refuse(409, "state_mismatch");
    if (!supportsFeature(machine, "machine_stop")) return refuse(409, "runtime_outdated");
    const wanted = machine.stop_wanted?.order;
    if (wanted?.kind === "start" && wanted.generation === item.generation) return accepted(machine);
    const mark = machine.stop?.mark;
    if (mark?.kind !== "rest" || mark.phase !== "stopped" || mark.generation !== item.generation) return refuse(409, "state_mismatch");
    return ordered(deps, ctx, machine, { kind: "start", order_id: newIdempotencyKey(ctx.clock), generation: item.generation });
  };
}
