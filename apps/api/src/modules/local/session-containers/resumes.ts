import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { type MachineRow, SESSION_CONTAINERS_MAX, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { supportsFeature } from "../../machines/features.ts";
import { loadProject } from "../../projects/rows.ts";
import { accountSecretRows } from "../../secrets/delivery.ts";
import type { LocalDeps } from "../deps.ts";
import { isWorkSession, readContainers } from "../consultations.ts";
import { isClaudeEnded } from "../held-inputs.ts";
import { ownMachine, readInputs } from "../inputs.ts";
import { chooseClouds } from "../session-clouds.ts";
import { chooseSecrets } from "../session-secrets.ts";
import { restartStart } from "../session-restarts.ts";
import { carryFor } from "../session-carries.ts";
import { maySplitBranches, movedBranches } from "../session-branches.ts";
import { moveWrites, openSourceOf, retireTargetOf } from "../session-moves.ts";
import { whenFlagOn } from "../../saas/index.ts";
import { failedAtLimit } from "../../teams/rules.ts";
import { type Change, type ChangeItem, changeHandler } from "./changes.ts";
import { type CheckContext, type Startable, consultationRefused, privateCheck, startable } from "./starts.ts";
import { NOT_FOUND, STATE_MISMATCH, type Patch, accepted, automaticBy, instruct, refuse } from "./rows.ts";
import { accountSeen } from "./secrets.ts";
import { closingLinks, discardingCarry, forced } from "./stops.ts";
import { withoutMaterials } from "./consultations.ts";

// 再開・再起動と、別の PC へ移す操作

type Resumable = { readonly can: Startable; readonly secretIds: readonly string[]; readonly clouds: readonly CloudName[] };

// 再開してよいかの照らし（席・プロジェクト・使用するチーム・相談の決まり・渡すシークレットとクラウド）。再開と再起動で同じものを通す
async function resumable(deps: LocalDeps, ctx: CheckContext, machine: MachineRow, row: SessionContainerRow, item: ChangeItem): Promise<Resumable | HandlerOutput> {
  // 登録を解除した ndf-home のセッション。会話は読めるので、再開できない理由を返す
  if ((await loadProject(ctx.db, row.project_id))?.row.current_team_id === undefined && (await isWorkSession(ctx.db, row))) return refuse(409, "work_repository_removed");
  const can = await startable(ctx, machine, row.project_id, row.repository);
  if ("result" in can) return can;
  const materials = item.materials ?? row.consultation?.materials ?? [];
  const refused = row.consultation === undefined ? null : consultationRefused(machine, materials);
  if (refused !== null) return refused;
  // ミッションのセッションには、選ばなくても、始めたときのアカウントグループで使える本人のアカウントのものがすべて渡る。それ以外のシークレットとクラウドの証明は相談に渡さず、選んだ値が黙って落ちないよう断る
  const account = row.consultation?.mission === true && (item.secret_ids?.length ?? 0) > 0 ? await accountSecretRows(ctx.db, machine.user_id, row.account_group) : [];
  if (row.consultation !== undefined && ((item.secret_ids ?? []).some((id) => !account.some((secret) => secret.secret_id === id)) || (item.clouds?.length ?? 0) > 0)) return STATE_MISMATCH;
  const secrets = await chooseSecrets(ctx.db, { userId: machine.user_id, projectId: row.project_id, teamId: can.teamId, accountGroup: row.account_group }, can.repository, row.consultation === undefined ? item.secret_ids : [], deps.isPrivateRepository);
  if (!secrets.ok) return { result: secrets, writes: [] };
  const clouds = row.consultation === undefined ? await chooseClouds(can.project, item.clouds, privateCheck(deps, can.repository)) : { ok: true as const, clouds: [] };
  if (!clouds.ok) return refuse(409, clouds.reason);
  return { can, secretIds: secrets.ids, clouds: clouds.clouds };
}

export const resume = (deps: LocalDeps): Change => async (row, ctx, machine, item) => {
  if (item.to_machine_id !== undefined && item.to_machine_id !== row.machine_id) {
    const target = await ownMachine(ctx, item.to_machine_id);
    return target === null ? NOT_FOUND : await startMove(deps, row, ctx, item, target, automaticBy(ctx.principal));
  }
  if (row.state === "stopping") return await cancelStop(deps, row, ctx, machine);
  if (row.state === "deleting" || row.state === "moved") return STATE_MISMATCH;
  // コンテナは動いているが Claude Code だけが終わったセッションは、始め直す
  const isEnded = row.state === "running" && row.instruction === null && isClaudeEnded(row, await readInputs(ctx.db, row.machine_id, ctx.clock.epochMs()));
  if (row.state !== "stopped" && row.state !== "failed" && !isEnded) return accepted(row);
  return await startAgain(deps, row, ctx, machine, item, automaticBy(ctx.principal));
};

// 移してはならない理由。移してよければ null。held は移す先の PC にある行で、before はそのうちの同じセッションの行
async function refusalToMove(ctx: CheckContext, row: SessionContainerRow, target: MachineRow, held: readonly SessionContainerRow[], before: SessionContainerRow | undefined): Promise<HandlerOutput | null> {
  if (row.state !== "stopped" || row.instruction !== null || row.moving_to !== undefined || (await openSourceOf(ctx.db, row)) !== null) return STATE_MISMATCH;
  // 移す先に行が残っていてよいのは、前に移してきて、もう動いていないものだけ
  if (before !== undefined && (before.state !== "moved" || before.instruction !== null)) return STATE_MISMATCH;
  if (!supportsFeature(target, "session_move")) return refuse(409, "runtime_outdated");
  return before === undefined && held.length >= SESSION_CONTAINERS_MAX ? { result: failedAtLimit(409, "session_containers_full", held.length, SESSION_CONTAINERS_MAX), writes: [] } : null;
}

// 停止中のセッションを、自分の別の PC で再開する（docs/nd-factory/session-move.md）。移す先の PC で再開と同じ照らしを通し、渡す組は選ばなければ今の組を写す。
// 元の行は、移す先が起こしてよいかを確かめるまで停止中のままで、元の PC で再開すると取りやめになる
export async function startMove(deps: LocalDeps, row: SessionContainerRow, ctx: CheckContext, item: ChangeItem, target: MachineRow, automatic: Automatic): Promise<HandlerOutput> {
  const rows = await readContainers(ctx.db, target.machine_id);
  const before = rows.find((r) => r.session_id === row.session_id);
  // 同じ指示の 2 回目
  if (row.moving_to === target.machine_id && before !== undefined) return accepted(before);
  const refusal = await refusalToMove(ctx, row, target, rows, before);
  if (refusal !== null) return refusal;
  const carry = await carryFor(ctx.db, row, target, ctx.clock.epochMs());
  if (typeof carry === "string") return refuse(409, carry);
  const checked = await resumable(deps, ctx, target, row, { secret_ids: item.secret_ids ?? row.secret_ids ?? [], clouds: item.clouds ?? row.clouds ?? [] });
  if ("result" in checked) return checked;
  const branches = await movedBranches(ctx.db, row, { machine_id: target.machine_id, session_id: row.session_id }, maySplitBranches({ db: ctx.db, stableReads: deps.stableReads ?? 0, ...(deps.log === undefined ? {} : { log: deps.log }) }, target.user_id));
  const moved = moveWrites(row, target, before, { team_id: checked.can.teamId, secret_ids: [...checked.secretIds], clouds: [...checked.clouds], carried: { created_at: carry.created_at, omitted: carry.omitted }, ...branches.patch, ...keptAutomatic(row, automatic) }, ctx.clock.iso());
  return accepted(moved.row, [...moved.writes, ...branches.writes, ...checked.can.checks]);
}

type Automatic = Pick<Patch, "start_automatic">;
// AI か仕組みの頼みがストレージの空きを待っている間に人が「再開」を押しても、その頼みは残す
const keptAutomatic = (row: SessionContainerRow, automatic: Automatic): Automatic => (row.problem?.waiting?.resumes === true ? { start_automatic: true } : automatic);

// 止まっているセッションを、照らしを通して始める指示に替える。別の PC へ移す準備の途中なら、取りやめる。前に作ったコピーは消し、古い中身で続けさせない。
// automatic は、人の操作から呼ぶときだけ渡す
export async function startAgain(deps: LocalDeps, row: SessionContainerRow, ctx: CheckContext, machine: MachineRow, item: ChangeItem, automatic: Automatic = { start_automatic: true }): Promise<HandlerOutput> {
  const checked = await resumable(deps, ctx, machine, row, item);
  if ("result" in checked) return checked;
  const { can } = checked;
  // 止めている間にプロジェクトのチームが移ることがある
  const now = ctx.clock.iso();
  // 相談を再開するときに選び直した材料
  const consultation = row.consultation === undefined || item.materials === undefined ? {} : { consultation: { ...withoutMaterials(row.consultation), ...(item.materials.length === 0 ? {} : { materials: [...item.materials] }) } };
  const out = instruct(row, { state: "resuming", step: "image", instruction: "start", team_id: can.teamId, secret_ids: [...checked.secretIds], clouds: [...checked.clouds], resumed_at: now, ...keptAutomatic(row, automatic), ...consultation, ...(await accountSeen(ctx.db, machine.user_id, row)) }, now);
  return await discardingCarry(deps, ctx.db, { ...out, writes: [...out.writes, ...(await retireTargetOf(ctx.db, row, now)), ...can.checks] }, [row.machine_id], row.session_id);
}

// 止める途中（支度の間）の取りやめ（session-restarts.md の「支度の進みと切り替え」）。再起動と同じく、再開の照らしを今渡している組のまま通し、
// 始める指示に替える。nd ランタイムは支度を打ち切り、動いているコンテナで始め直す（区切ったキューと実行は続きから進む）。もう止まっていれば再開になる
async function cancelStop(deps: LocalDeps, row: SessionContainerRow, ctx: HandlerContext, machine: MachineRow): Promise<HandlerOutput> {
  const checked = await resumable(deps, ctx, machine, row, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
  if ("result" in checked) return checked;
  const now = ctx.clock.iso();
  const out = instruct(row, { state: "resuming", step: "image", instruction: "start", team_id: checked.can.teamId, resumed_at: now, ...automaticBy(ctx.principal) }, now);
  return { ...out, writes: [...out.writes, ...checked.can.checks] };
}

// 再起動（#1494。session-containers.md の「再起動」）。止める前に再開と同じ照らしを、今渡している組のまま通し、断るものは止めずに断る。
// 停止の指示と再起動の印（restart_at）を残し、止まった知らせを受けたら API が再開を指示する。フロントを閉じても、nd ランタイムが起き直しても続く
const restart = (deps: LocalDeps): Change => async (row, ctx, machine, item) => {
  const start = restartStart(row);
  // 支度の途中に強制再起動を押したら、再開の印を残したまま強制に切り替える
  if (start === "restarting" && item.force === true && row.force !== true) return instruct(row, { state: "stopping", step: "stop", instruction: "stop", restart_at: row.restart_at ?? ctx.clock.iso(), force: true, ...automaticBy(ctx.principal) }, ctx.clock.iso());
  if (start === "restarting") return accepted(row);
  if (start === "refused") return STATE_MISMATCH;
  const checked = await resumable(deps, ctx, machine, row, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
  if ("result" in checked) return checked;
  const now = ctx.clock.iso();
  const out = instruct(row, { state: "stopping", step: "stop", instruction: "stop", restart_at: now, ...forced(item.force), ...automaticBy(ctx.principal) }, now);
  return { ...out, writes: [...out.writes, ...checked.can.checks] };
};

// 移す先を選んだ再開だけを、フィーチャートグル session_move で隠す
const resumeHandler = (deps: LocalDeps): Handler => {
  const handler = changeHandler(resume(deps));
  const moving = whenFlagOn(deps.flags ?? { isOn: async () => false }, "session_move", handler);
  return (raw, ctx) => ((raw as ChangeItem).to_machine_id === undefined ? handler : moving)(raw, ctx);
};

export const resumeHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_containers.resume": resumeHandler(deps),
  "session_containers.restart": changeHandler(async (row, ctx, machine, item) => closingLinks(deps, await restart(deps)(row, ctx, machine, item), row, ctx)),
});
