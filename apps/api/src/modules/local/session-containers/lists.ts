import { isPausedContainer, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import { approvalMarksOf } from "../../decisions/waiting.ts";
import { supportsFeature } from "../../machines/features.ts";
import { readOwnerMachines } from "../../machines/rows.ts";
import type { LocalDeps } from "../deps.ts";
import { hiddenContainers, readContainers } from "../consultations.ts";
import { WAKE_WINDOW_MS } from "../inputs.ts";
import { canPause } from "../session-pauses.ts";
import { withoutTexts } from "../handovers.ts";
import { EMPTY_LIST, readsOwnLocal } from "../visibility.ts";
import { wakeMachines } from "../wake.ts";
import { carriedCopies, isMoveOn, usableCarries } from "../session-carries.ts";
import { isAwaited } from "../session-moves.ts";
import { shownExtension } from "../context-extensions.ts";

// 一覧の読み出し（session_containers.list）

// マシンごとの、承認待ちが変わったと分かる値を引く関数。読めなかったマシンは入れない（フロントは 30 秒ごとの読み直しで続け、一覧は止めない）
async function readApprovalMarks(deps: LocalDeps, ctx: HandlerContext, machines: readonly MachineRow[]): Promise<ReadonlyMap<string, (containerId: string) => string>> {
  const read = await Promise.all(
    machines.map(async ({ machine_id }) => {
      try {
        return [[machine_id, await approvalMarksOf(ctx.db, machine_id, ctx.clock.epochMs())] as const];
      } catch (error) {
        deps.log?.warn("承認待ちが変わったと分かる値を作れない", { machine_id, error: error instanceof Error ? error.name : "unknown" });
        return [];
      }
    }),
  );
  return new Map(read.flat());
}

// 一覧に出す、元の PC に残る分を消してよいか（セッションの ID ごと）。1 台のマシンの行のうち、別の PC へ移した元の行だけが当たる
async function settledMarks(deps: LocalDeps, db: Db, machine: MachineRow, rows: readonly SessionContainerRow[]): Promise<ReadonlyMap<string, boolean>> {
  const left = rows.filter((row) => row.carry_settled !== undefined);
  if (left.length === 0 || !(await isMoveOn(deps, machine))) return new Map();
  return new Map(await Promise.all(left.map(async (row) => [row.session_id, !(await isAwaited(db, row))] as const)));
}

// 自分のマシンのコンテナを返す。本人が読み、残したばかりの指示があれば、そのマシンを起こす。
// 作る操作の中では確定の前にしか起こせず、nd ランタイムが先に読んで取りこぼすため、フロントが作った直後に読むここで起こす
function listHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const { principal } = ctx;
    const wanted = (raw as { readonly machine_id?: string }).machine_id;
    if (!readsOwnLocal(principal)) return EMPTY_LIST;
    const machines = (await readOwnerMachines(ctx.db, principal.userId)).filter((m) => m.state !== "deleted" && (wanted === undefined || m.machine_id === wanted));
    const [read, hidden, marks] = await Promise.all([
      Promise.all(machines.map((m) => readContainers(ctx.db, m.machine_id))),
      hiddenContainers(ctx),
      isSelf(principal) ? readApprovalMarks(deps, ctx, machines) : new Map<string, never>(),
    ]);
    const rows = read.map((of) => of.filter((row) => !hidden.has(row.session_id)));
    for (const [index, machine] of machines.entries()) {
      const fresh = rows[index]?.some((row) => row.instruction !== null && ctx.clock.epochMs() - Date.parse(row.updated_at) < WAKE_WINDOW_MS) === true;
      if (isSelf(principal) && fresh) await wakeMachines(deps, ctx.db, principal.userId, { type: "session", machineId: machine.machine_id });
    }
    const carries = await Promise.all(machines.map((machine, index) => usableCarries(deps, ctx.db, machine, rows[index] ?? [], ctx.clock.epochMs())));
    const carried = await Promise.all(machines.map((machine, index) => carriedCopies(deps, ctx.db, machine, rows[index] ?? [], ctx.clock.epochMs())));
    const settled = await Promise.all(machines.map((machine, index) => settledMarks(deps, ctx.db, machine, rows[index] ?? [])));
    // 延長の待ちは、答えられる人にだけ返す（context-extension.md の「API とフロント」）
    const isExtendable = isSelf(principal) && (await deps.flags?.isOn("context_extension", principal.userId)) === true;
    // 一時停止できるかは、操作できる人にだけ返す
    const pausers = new Set(machines.filter((machine) => supportsFeature(machine, "pause")).map(({ machine_id }) => machine_id));
    const isPauseOn = isSelf(principal) && pausers.size > 0 && (await deps.flags?.isOn("session_pause", principal.userId)) === true;
    // 連れて止めた検証環境の名前は、トグルが On の間だけ返す
    const isLocalEnvOn = rows.some((of) => of.some((row) => row.stopped_local_env !== undefined)) && (await deps.flags?.isOn("local_environment", principal.userId)) === true;
    const items = rows.flatMap((of, index) => of.map((row) => ({ ...row, extension: isExtendable ? shownExtension(row, ctx.clock.epochMs()) : undefined, carry: carries[index]?.get(row.session_id), carried: carried[index]?.get(row.session_id), carry_settled: settled[index]?.get(row.session_id) }))).map(({ machine_id, session_id, project_id, repository, branch, name, short_id, repository_facts, consultation, push, handover, continued_run, continue_from, dismissed_runs, dismissed_items, queue_order, queue_adds, resumed_at, restart_at, standby_at, paused_at, instruction, force, secret_ids, clouds, live_secrets, project_image, docker_problem, state, step, problem, unsaved, stop_left, stopped_local_env, moving_to, moved_to, moved_from, extension, carry, carried, carry_settled, created_at, updated_at }) => ({
      machine_id,
      session_id,
      project_id,
      repository,
      branch,
      name: name ?? null,
      short_id: short_id ?? null,
      repository_facts: repository_facts ?? null,
      consultation: consultation === undefined ? null : { ...consultation, push: push ?? null, handover: handover === undefined ? null : withoutTexts(handover) },
      continued_run: continued_run ?? null,
      ...(continue_from === undefined ? {} : { continue_from }),
      dismissed_runs: dismissed_runs ?? [],
      dismissed_items: dismissed_items ?? [],
      ...(queue_order === undefined ? {} : { queue_order }),
      ...(queue_adds === undefined ? {} : { queue_adds: queue_adds.map(({ github_user_ids: _users, ...add }) => add) }),
      ...(resumed_at === undefined ? {} : { resumed_at }),
      ...(restart_at === undefined ? {} : { restarting: true as const }),
      ...(state === "running" && typeof standby_at === "string" ? { standby_at } : {}),
      ...(paused_at !== undefined && isPausedContainer({ state }) ? { paused_at } : {}),
      ...(isPauseOn && pausers.has(machine_id) && canPause({ state, instruction }) ? { pausable: true as const } : {}),
      ...(force === true && (state === "stopping" || state === "deleting") ? { force } : {}),
      ...(secret_ids === undefined || secret_ids.length === 0 ? {} : { secret_ids }),
      ...(clouds === undefined || clouds.length === 0 ? {} : { clouds }),
      ...(live_secrets === true ? { live_secrets } : {}),
      ...(project_image === undefined ? {} : { project_image }),
      ...(docker_problem === undefined ? {} : { docker_problem }),
      state,
      step,
      problem,
      unsaved,
      ...(stop_left === undefined ? {} : { stop_left }),
      ...(stopped_local_env === undefined || !isLocalEnvOn ? {} : { stopped_local_env }),
      ...(marks.has(machine_id) ? { approvals_mark: marks.get(machine_id)?.(session_id) } : {}),
      ...(moving_to === undefined ? {} : { moving_to }),
      ...(moved_to === undefined ? {} : { moved_to }),
      ...(moved_from === undefined ? {} : { moved_from }),
      ...(extension === undefined ? {} : { context_extension: extension }),
      ...(carry === undefined ? {} : { carry }),
      ...(carried === undefined ? {} : { carried }),
      ...(carry_settled === undefined ? {} : { carry_settled }),
      created_at,
      updated_at,
    }));
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };
}

export const listHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_containers.list": listHandler(deps),
});
