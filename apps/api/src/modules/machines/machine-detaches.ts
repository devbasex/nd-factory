import type { DetachChangesUpdateRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { type DetachAnswer, type DetachChange, detachChangesCodec, type DetachChangesRow, type MachineDetach } from "@nd-factory/contracts/rows/local/machine-detaches";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem, type UpdateAction } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { ownerMachine } from "../local/inputs.ts";
import { machineSecretNames } from "../local/session-secrets.ts";
import { whenFlagOn } from "../saas/index.ts";
import { loadDetachChanges } from "./detach-rows.ts";
import { supportsFeature } from "./features.ts";
import type { MachineDeps } from "./index.ts";
import { stateOf } from "./limits.ts";
import { retireMachine } from "./registry.ts";
import { type Machine, machineWrite } from "./machine-form.ts";

// PC の切り離し（docs/nd-factory/detail/pc-stops.md）。
// 無くした・壊れた PC（#2814）は、サーバーの側だけで行う。登録の解除は machines.delete と同じ処理で行い、待っている承認の依頼は、解除したマシンの消去（定期の処理）が取り消す。
// つながっている PC（#2815）は、止める・数える・残す・消すを PC が行い、サーバーは指示・変更の一覧・選んだ答えを受け渡すだけにする。登録は、PC が消す前に自分で解除する

type Connected = { readonly step: "start" } | { readonly step: "answer"; readonly detach_id: string; readonly answers: readonly DetachAnswer[] };
type DetachItem = { readonly machine_id: string; readonly removal_kind: MachineDetach["removal_kind"]; readonly connected?: Connected };

const refuse = (status: 404 | 409, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });

/** 切り離す。connected が無ければ、オフラインの PC だけを受ける。つながっている PC は、PC の中の変更を残してから切り離すので、connected で段を分けて受ける */
export function machineDetachesCreateHandler(deps: MachineDeps): Handler {
  return whenFlagOn(deps.flags ?? { isOn: async () => false }, "machine_detach", async (raw, ctx) => {
    const { machine_id, removal_kind, connected } = raw as DetachItem;
    const machine = await ownerMachine(ctx, machine_id);
    if (machine === null) return refuse(404, "not_found");
    // どちらを求めたかと PC の様子が違えば断る。切り離しを始めたつもりの人の登録を、変更を残さずに解除しない。
    // つながっている間に始めた切り離しは、PC がつながり直せば同じ内容で続けられるので、それが分かる理由を返す
    const state = stateOf(machine, ctx.clock.epochMs());
    if (connected !== undefined && state === "offline") return refuse(409, "machine_offline");
    if (state !== (connected === undefined ? "offline" : "online")) return refuse(409, "state_mismatch");
    if (connected !== undefined) return await detachConnected(ctx, machine, removal_kind, connected);
    // 解除した後はセッションの行を消すので、名前は先に読む
    const secret_names = await machineSecretNames(ctx.db, machine);
    return { result: { ok: true, item: { machine_id: machine.machine_id, secret_names } }, writes: await retireMachine(deps, ctx, machine, removal_kind) };
  });
}

async function detachConnected(ctx: HandlerContext, machine: Machine, removal_kind: MachineDetach["removal_kind"], connected: Connected): Promise<HandlerOutput> {
  if (!supportsFeature(machine, "machine_detach")) return refuse(409, "runtime_outdated");
  return connected.step === "start" ? started(ctx, machine, removal_kind) : await answered(ctx, machine, removal_kind, connected);
}

const accepted = (machine: MachineRow, writes: readonly TransactItem[]): HandlerOutput => ({ result: { ok: true, item: { machine_id: machine.machine_id, secret_names: [] } }, writes });
const detachSet = (value: MachineDetach): UpdateAction => ({ kind: "set", path: "detach", value });

/** 始める。もう止めていれば残し直さない。一覧が届いた後や失敗した後は、止める所から始め直す。答えを受けた後は、PC が残し始めうるので受けない */
function started(ctx: HandlerContext, machine: Machine, removal_kind: MachineDetach["removal_kind"]): HandlerOutput {
  const phase = machine.detach?.phase;
  if (phase === "answered" || phase === "saving") return refuse(409, "state_mismatch");
  if (phase === "stopping") return accepted(machine, []);
  const detach: MachineDetach = { detach_id: newIdempotencyKey(ctx.clock), phase: "stopping", problem: null, removal_kind, at: ctx.clock.iso() };
  // まだ受けていない「戻す」と「終了する」は取り消す。終了すると、切り離しを続ける常駐がいなくなる
  const pending = machine.stop_wanted?.order.kind;
  const superseded: UpdateAction[] = pending === "start" || pending === "quit" ? [{ kind: "remove", path: "stop_wanted" }] : [];
  return accepted(machine, machineWrite(machine, [detachSet(detach), ...superseded]));
}

const COUNTED = ["changes", "commits", "stashes", "digest"] as const;

/** 一覧の全部に、選べる答えが 1 つずつあり、確かめた数が一覧と同じか */
function matchesList(changes: readonly DetachChange[], answers: readonly DetachAnswer[]): boolean {
  const byId = new Map(answers.map((answer) => [answer.change_id, answer]));
  return (
    answers.length === changes.length &&
    changes.every((change) => {
      const answer = byId.get(change.change_id);
      return answer !== undefined && change.choices.includes(answer.choice) && COUNTED.every((name) => answer[name] === change[name]);
    })
  );
}

/** 選んだ答えを受ける。一覧と 1 つでも合わなければ、何も残さずに断る */
async function answered(ctx: HandlerContext, machine: Machine, removal_kind: MachineDetach["removal_kind"], { detach_id, answers }: Extract<Connected, { step: "answer" }>): Promise<HandlerOutput> {
  const { detach } = machine;
  if (detach?.detach_id !== detach_id || detach.phase !== "choosing") return refuse(409, "state_mismatch");
  const { read, current } = await loadDetachChanges(ctx.db, machine);
  if (read === null || current === null || !matchesList(current.changes, answers)) return refuse(409, "detach_changes_mismatch");
  const at = ctx.clock.iso();
  return accepted(machine, [
    ...machineWrite(machine, [detachSet({ ...detach, phase: "answered", problem: null, removal_kind, at })]),
    replaceRead({ table: "local", codec: detachChangesCodec, read, next: { ...read.row, answers: [...answers], updated_at: at }, onConflict: "rebuild" }),
  ]);
}

/** PC からの知らせを当てる、マシンの行の detach と書き込み。取りやめたか、答えを待つ所へ戻っていれば null */
export async function detachReport(db: Db, machine: MachineRow, request: DetachChangesUpdateRequest, nowIso: string): Promise<{ readonly detach: MachineDetach; readonly writes: readonly TransactItem[] } | null> {
  const { detach } = machine;
  if (detach?.detach_id !== request.detach_id) return null;
  // 前の知らせの capacity は、次の進みへ持ち越さない
  const { capacity: _capacity, ...kept } = detach;
  const next = { ...kept, at: nowIso };
  switch (request.phase) {
    case "failed":
      return { detach: { ...next, phase: "failed", problem: request.problem, ...(request.capacity === undefined ? {} : { capacity: request.capacity }) }, writes: [] };
    case "saving":
      return detach.phase === "answered" || detach.phase === "saving" ? { detach: { ...next, phase: "saving", problem: null }, writes: [] } : null;
    case "choosing":
      return { detach: { ...next, phase: "choosing", problem: request.problem }, writes: [await listWrite(db, machine, request, nowIso)] };
  }
}

/** 一覧を上書きし、前の答えを捨てる。同じマシンの要求は、マシンの行の版で 1 つずつ確定する */
async function listWrite(db: Db, machine: MachineRow, { detach_id, changes }: Extract<DetachChangesUpdateRequest, { phase: "choosing" }>, updated_at: string): Promise<TransactItem> {
  const { read } = await loadDetachChanges(db, machine);
  const next: Omit<DetachChangesRow, "version" | "incarnation" | "schema_version"> = { machine_id: machine.machine_id, detach_id, changes, answers: null, updated_at };
  return read === null
    ? putIfAbsent({ table: "local", item: rowToCreate(detachChangesCodec, { ...next, version: 1 }), onConflict: "fail" })
    : replaceRead({ table: "local", codec: detachChangesCodec, read, next: { ...read.row, ...next }, onConflict: "fail" });
}
