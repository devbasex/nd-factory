import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow, MachineStopOrder } from "@nd-factory/contracts/rows/local";
import type { UpdateAction } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { ownerMachine, WAKE_WINDOW_MS } from "../local/inputs.ts";
import { wakeMachines } from "../local/wake.ts";
import { awaitedDetachAt, dropDetachChanges } from "./detach-rows.ts";
import { supportsFeature } from "./features.ts";
import type { MachineDeps } from "./index.ts";
import type { MachineListRow } from "./limits.ts";
import { type Machine, machineWrite } from "./machine-form.ts";

// PC を休ませる・終了する・戻す指示を作る操作と、その受け渡し（#1769・#1923。docs/nd-factory/pc-stop.md）。サーバーはマシンの行に指示（stop_wanted）と、PC から届いた印の写し（stop）を持つだけで、
// 止める・戻すのは PC の nd ランタイムが行う。正本は PC の印である

type Stops = Pick<MachineRow, "stop" | "stop_wanted">;

/** 休ませた・終了したか、その操作を PC がまだ受けていないか、切り離している途中か。真の間は、始める操作を断る（pc-stop.md の「自動では動き出さない」） */
export const isResting = ({ stop, stop_wanted, detach }: Stops & Pick<MachineRow, "detach">): boolean => detach !== undefined || (stop_wanted !== undefined && stop_wanted.order.kind !== "start") || (stop !== undefined && stop.mark.phase !== "starting");

/**
 * このハートビートの前に、持ち主が PC を休ませたか終了したか。row はハートビートを書く前の行なので、戻した後の初めての回も真になる。
 * つながらない間に休ませて戻した PC は、届いた印で分かる。PC の再起動などの後の再開（from が os）は含めない
 */
export const hasRested = (row: Parameters<typeof isResting>[0], reported: HeartbeatRequest["stop"]): boolean => isResting(row) || (row.stop === undefined && reported !== undefined && reported.from !== "os");

/** 受けられない版に戻った PC への、終了する指示か。渡すと応答ごと読めなくなるので、渡さずに取り消す */
const isUndeliverable = (order: MachineStopOrder, canQuit: boolean): boolean => order.kind === "quit" && !canQuit;

/** ハートビートのうち、印の写しと受けた指示 */
type StopReport = Pick<HeartbeatRequest, "stop" | "stop_progress" | "stop_taken" | "stop_sessions_remaining">;

/** ハートビートが届けた写しと受けた指示を、マシンの行に当てる列。印の無いハートビートは、休ませていないこと */
export function stopColumns(row: Stops, request: StopReport, nowIso: string, canQuit: boolean): { readonly set: Record<string, unknown>; readonly remove: readonly string[] } {
  const taken = row.stop_wanted !== undefined && (row.stop_wanted.order.order_id === request.stop_taken || isUndeliverable(row.stop_wanted.order, canQuit));
  const remaining = request.stop_sessions_remaining ?? 0;
  return {
    set: request.stop === undefined ? {} : { stop: { mark: request.stop, progress: request.stop_progress ?? null, received_at: nowIso, ...(remaining > 0 ? { sessions_remaining: remaining } : {}) } },
    remove: [...(request.stop === undefined && row.stop !== undefined ? ["stop"] : []), ...(taken ? ["stop_wanted"] : [])],
  };
}

/** ハートビートの応答で渡す指示。PC がもう受けているか、受けられない版なら無い */
export const stopOrderFor = ({ stop_wanted }: Stops, taken: string | undefined, canQuit: boolean): MachineStopOrder | null => (stop_wanted === undefined || stop_wanted.order.order_id === taken || isUndeliverable(stop_wanted.order, canQuit) ? null : stop_wanted.order);

type StopView = MachineListRow["stop"];

/** machines.list の stop */
export const stopView = (row: MachineRow): StopView => ({
  supported: supportsFeature(row, "machine_stop"),
  quit_supported: supportsFeature(row, "machine_quit"),
  reported: row.stop ?? null,
  wanted: row.stop_wanted === undefined ? null : { kind: row.stop_wanted.order.kind, force: row.stop_wanted.order.kind !== "start" && row.stop_wanted.order.force, at: row.stop_wanted.at },
});

/** 起こすセッションの残りの数を除く。切った分はどのプロジェクトのものか分からないので、見えないプロジェクトの分を含みうる委任に出さない */
export function withoutRemaining(view: StopView): StopView {
  if (view.reported === null) return view;
  const { sessions_remaining: _unknown, ...reported } = view.reported;
  return { ...view, reported };
}

/** 委任に見せないセッションを除く。止まらなかったコンテナの名前は、セッションの ID を含む */
export function withoutHidden(view: StopView, hidden: ReadonlySet<string>): StopView {
  if (view.reported === null || hidden.size === 0) return view;
  const { mark, progress } = view.reported;
  const isShown = ({ session_id }: { readonly session_id: string }): boolean => !hidden.has(session_id);
  return {
    ...view,
    reported: {
      ...view.reported,
      mark: {
        ...mark,
        sessions: mark.sessions.filter((session_id) => isShown({ session_id })),
        left: mark.left.filter((name) => ![...hidden].some((sessionId) => name.includes(sessionId))),
        ...(mark.broken === undefined ? {} : { broken: mark.broken.filter(isShown) }),
      },
      progress: progress === null ? null : { ...progress, sessions: progress.sessions.filter(isShown) },
    },
  };
}

/** 残したばかりの指示がある自分のマシンを起こす（machines.list が読むたびに呼ぶ）。作る操作の中では確定の前にしか起こせず、PC が先に読んで取りこぼす */
export async function wakeStops(deps: MachineDeps, ctx: HandlerContext, rows: readonly MachineRow[]): Promise<void> {
  const isRecent = (at: string | undefined): boolean => at !== undefined && ctx.clock.epochMs() - Date.parse(at) < WAKE_WINDOW_MS;
  for (const { stop_wanted, detach, user_id, machine_id } of rows) {
    if (!isRecent(stop_wanted?.at) && !isRecent(awaitedDetachAt(detach))) continue;
    await wakeMachines(deps, ctx.db, user_id as Id<"usr">, { type: "stop", machineId: machine_id });
  }
}

const refuse = (status: 404 | 409, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });

/** 指示を残す。同じ指示を PC がまだ受けていなければ、残し直さない */
function ordered(ctx: HandlerContext, machine: Machine, isPending: boolean, order: MachineStopOrder): HandlerOutput {
  const result = { ok: true, item: { machine_id: machine.machine_id } } as const;
  if (isPending) return { result, writes: [] };
  const wanted: UpdateAction = { kind: "set", path: "stop_wanted", value: { order, at: ctx.clock.iso() } };
  // 戻すときは、切り離しを取りやめて一覧も消す
  if (order.kind === "start" && machine.detach !== undefined) return { result, writes: [...machineWrite(machine, [wanted, { kind: "remove", path: "detach" }]), dropDetachChanges(machine.machine_id)] };
  return { result, writes: machineWrite(machine, [wanted]) };
}

/** もう終了し終えているか。終了した PC に指示を残すと、PC で戻した後に届いて、また終了する */
const hasQuit = ({ stop }: Stops): boolean => stop?.mark.kind === "quit" && stop.mark.phase === "stopped" && stop.mark.left.length === 0 && stop.progress?.failed !== true;

/**
 * 休ませるか、終了する。休ませるのは、受けた時点の PC の状態に当てるので、今の写しは見ない。
 * まだ受けていない止める指示と重なったら強い方にそろえる（終了するを休ませるに、今すぐ止めるをふつうの止めるに弱めない）。
 * 切り離しの途中の PC は、終了すると切り離しを続けられないので、終了するだけを断る
 */
export const machineStopsCreateHandler: Handler = async (raw, ctx) => {
  const { machine_id, kind: asked = "rest", force: isForced } = raw as { readonly machine_id: string; readonly kind?: "rest" | "quit"; readonly force: boolean };
  const machine = await ownerMachine(ctx, machine_id);
  if (machine === null) return refuse(404, "not_found");
  if (!supportsFeature(machine, "machine_stop")) return refuse(409, "runtime_outdated");
  if (asked === "quit" && !supportsFeature(machine, "machine_quit")) return refuse(409, "runtime_outdated");
  if (asked === "quit" && machine.detach !== undefined) return refuse(409, "state_mismatch");
  const pending = machine.stop_wanted?.order;
  const waiting = pending === undefined || pending.kind === "start" ? null : pending;
  const kind = waiting?.kind === "quit" ? "quit" : asked;
  const force = isForced || waiting?.force === true;
  const isPending = waiting === null ? asked === "quit" && pending === undefined && hasQuit(machine) : waiting.kind === kind && waiting.force === force;
  return ordered(ctx, machine, isPending, { kind, order_id: newIdempotencyKey(ctx.clock), force });
};

/** 戻す。休ませ終えていて、押したときに見えていた印の世代が最後に届いた写しと同じときだけ受ける。終了した PC は、PC で戻す。切り離しの途中なら取りやめる。PC が選んだとおりに残し始めた後は、消し始めうるので受けない */
export const machineStartsCreateHandler: Handler = async (raw, ctx) => {
  const { machine_id, generation } = raw as { readonly machine_id: string; readonly generation: number };
  const machine = await ownerMachine(ctx, machine_id);
  if (machine === null) return refuse(404, "not_found");
  if (!supportsFeature(machine, "machine_stop")) return refuse(409, "runtime_outdated");
  const mark = machine.stop?.mark;
  if (mark?.kind !== "rest" || mark.phase !== "stopped" || mark.generation !== generation || machine.detach?.phase === "saving") return refuse(409, "state_mismatch");
  const waiting = machine.stop_wanted?.order;
  return ordered(ctx, machine, waiting?.kind === "start" && waiting.generation === generation && machine.detach === undefined, { kind: "start", order_id: newIdempotencyKey(ctx.clock), generation });
};
