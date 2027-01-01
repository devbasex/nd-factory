import { FIRST_ACCOUNT_GROUP } from "@nd-factory/contracts/rows/account-groups";
import { isPausedContainer, type MachineRow, type RepositoryFacts, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { frontWatchCodec, frontWatchKey } from "@nd-factory/contracts/rows/local/front-watches";
import { isSelf } from "@nd-factory/core/auth";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import { approvalMarksOf } from "../../decisions/waiting.ts";
import { supportsFeature } from "../../machines/features.ts";
import { frontNoticesOf } from "../../machines/front-check-notices.ts";
import { readOwnerMachines } from "../../machines/rows.ts";
import { load } from "../../projects/rows.ts";
import type { LocalDeps } from "../deps.ts";
import { hiddenContainers, readContainers } from "../consultations.ts";
import { WAKE_WINDOW_MS } from "../inputs.ts";
import { isResumeWanted } from "../held-inputs.ts";
import { canPause } from "../session-pauses.ts";
import { withoutTexts } from "../handovers.ts";
import { EMPTY_LIST, readsOwnLocal } from "../visibility.ts";
import { wakeMachines } from "../wake.ts";
import { carriedCopies, isMoveOn, usableCarries } from "../session-carries.ts";
import { repositoryFactsReader } from "../session-branches.ts";
import { isAwaited } from "../session-moves.ts";
import { shownExtension } from "../context-extensions.ts";

// 一覧の読み出し（session_containers.list）

// マシンごとの、承認待ちが変わったと分かる値を引く関数。読めなかったマシンは入れない（フロントは 30 秒ごとの読み直しで続け、一覧は止めない）
async function readApprovalMarks(deps: LocalDeps, ctx: HandlerContext, machines: readonly MachineRow[]): Promise<ReadonlyMap<string, (containerId: string) => string>> {
  const read = await Promise.all(
    machines.map(async (machine) => {
      const { machine_id } = machine;
      try {
        return [[machine_id, await approvalMarksOf(ctx.db, machine, ctx.clock.epochMs())] as const];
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

// 行の値があるときだけ、そのまま出す欄
const SHOWN_AS_IS = ["continue_from", "queue_order", "resumed_at", "project_image", "docker_problem", "handoffs_unregistered", "stop_left", "moving_to", "moved_to", "moved_from"] as const satisfies readonly (keyof SessionContainerRow)[];

const definedOf = <T extends object>(values: T): Partial<T> => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>;

const isFilled = (list: readonly unknown[] | undefined): boolean => list !== undefined && list.length > 0;

// 相談の印に、push と引継ぎの今を添える。引継ぎの文は返さない
const shownConsultation = ({ consultation, push, handover }: SessionContainerRow) => (consultation === undefined ? null : { ...consultation, push: push ?? null, handover: handover === undefined ? null : withoutTexts(handover) });

// その状態の間だけ意味を持つ欄
const stateFields = ({ state, restart_at, standby_at, paused_at, force, ...marks }: SessionContainerRow) => ({
  ...(isResumeWanted(marks) ? { resume_wanted: true as const } : {}),
  ...(restart_at === undefined ? {} : { restarting: true as const }),
  ...(state === "running" && typeof standby_at === "string" ? { standby_at } : {}),
  ...(paused_at !== undefined && isPausedContainer({ state }) ? { paused_at } : {}),
  ...(force === true && (state === "stopping" || state === "deleting") ? { force } : {}),
});

// セッションに渡したものの欄。空の組は出さない
const givenFields = ({ secret_ids, clouds, live_secrets }: SessionContainerRow) => ({
  ...(isFilled(secret_ids) ? { secret_ids } : {}),
  ...(isFilled(clouds) ? { clouds } : {}),
  ...(live_secrets === true ? { live_secrets } : {}),
});

// 使っているアカウントグループと、AI が引き継いだ印。列の無い行は、初めのもの
const groupFields = ({ account_group = FIRST_ACCOUNT_GROUP, account_group_inherited }: SessionContainerRow) => ({ account_group, ...definedOf({ account_group_inherited }) });

// セッションの ID で引く表の値の型
type ValueOf<F extends (...args: never[]) => Promise<ReadonlyMap<string, unknown>>> = Awaited<ReturnType<F>> extends ReadonlyMap<string, infer V> ? V : never;

// 行の外から引いた値。undefined の欄は出さない
type Looked = {
  readonly repository_facts: RepositoryFacts | null;
  readonly isPausable: boolean;
  readonly isPauseOutdated: boolean;
  readonly isLocalEnvOn: boolean;
  readonly isOwnerLogin: boolean;
  readonly approvals_mark: string | undefined;
  readonly context_extension: ReturnType<typeof shownExtension>;
  readonly refusals: SessionContainerRow["refusals"];
  readonly front_notices: ReturnType<typeof frontNoticesOf>;
  readonly carry: ValueOf<typeof usableCarries> | undefined;
  readonly carried: ValueOf<typeof carriedCopies> | undefined;
  readonly carry_settled: boolean | undefined;
};

// 一覧に出す 1 行
function listedRow(row: SessionContainerRow, { repository_facts, isPausable, isPauseOutdated, isLocalEnvOn, isOwnerLogin, ...looked }: Looked) {
  const { machine_id, session_id, project_id, repository, branch, state, step, problem, unsaved, created_at, updated_at } = row;
  return {
    machine_id,
    session_id,
    project_id,
    repository,
    branch,
    name: row.name ?? null,
    short_id: row.short_id ?? null,
    repository_facts,
    consultation: shownConsultation(row),
    continued_run: row.continued_run ?? null,
    dismissed_runs: row.dismissed_runs ?? [],
    dismissed_items: row.dismissed_items ?? [],
    ...(row.queue_adds === undefined ? {} : { queue_adds: row.queue_adds.map(({ github_user_ids: _users, ...add }) => add) }),
    ...definedOf(Object.fromEntries(SHOWN_AS_IS.map((key) => [key, row[key]]))),
    ...stateFields(row),
    ...(isPausable ? { pausable: true as const } : {}),
    ...(isPauseOutdated ? { pause_outdated: true as const } : {}),
    ...givenFields(row),
    ...(isOwnerLogin ? { ...groupFields(row), ...definedOf({ mission_session_id: row.mission_session_id }) } : {}),
    state,
    step,
    problem,
    unsaved,
    ...(isLocalEnvOn ? definedOf({ stopped_local_env: row.stopped_local_env }) : {}),
    ...definedOf(looked),
    created_at,
    updated_at,
  };
}

// 自分のマシンのコンテナを返す。本人が読み、残したばかりの指示があれば、そのマシンを起こす。
// 作る操作の中では確定の前にしか起こせず、nd ランタイムが先に読んで取りこぼすため、フロントが作った直後に読むここで起こす
function listHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const { principal } = ctx;
    const { machine_id: wanted, branches: isBranchesAsked = false } = raw as { readonly machine_id?: string; readonly branches?: true };
    if (!readsOwnLocal(principal)) return EMPTY_LIST;
    const machines = (await readOwnerMachines(ctx.db, principal.userId, false)).filter((m) => m.state !== "deleted" && (wanted === undefined || m.machine_id === wanted));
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
    const facts = await Promise.all(machines.map((machine, index) => repositoryFactsReader(ctx.db, machine.machine_id, rows[index] ?? [], isBranchesAsked)));
    // 延長の待ちは、答えられる人にだけ返す（context-extension.md の「API とフロント」）
    const isExtendable = isSelf(principal) && (await deps.flags?.isOn("context_extension", principal.userId)) === true;
    // 一時停止できるかは、操作できる人にだけ返す
    const pausers = new Set(machines.filter((machine) => supportsFeature(machine, "pause")).map(({ machine_id }) => machine_id));
    const isPauseOn = isSelf(principal) && rows.some((of) => of.some(canPause)) && (await deps.flags?.isOn("session_pause", principal.userId)) === true;
    // 連れて止めた検証環境の名前は、トグルが On の間だけ返す
    const isLocalEnvOn = rows.some((of) => of.some((row) => row.stopped_local_env !== undefined)) && (await deps.flags?.isOn("local_environment", principal.userId)) === true;
    // フロントとの食い違いと PC の途絶えを知らせたことは、持ち主のログインにだけ返す。トグルが Off の間は読まない。
    // 読み直し続ける表示の値なので、結果整合で読む（cost.md の「読み取りの多い操作」）
    const isFrontShown = principal.kind === "human" && (await deps.flags?.isOn("front_check", principal.userId)) === true;
    const watches = isFrontShown ? await Promise.all(machines.map(async (machine) => (await load(ctx.db, frontWatchCodec, frontWatchKey(machine), "local", false))?.row ?? null)) : [];
    const items = rows.flatMap((of, index) =>
      of.map((row) =>
        listedRow(row, {
          repository_facts: facts[index]?.(row) ?? null,
          isPausable: isPauseOn && pausers.has(row.machine_id) && canPause(row),
          isPauseOutdated: isPauseOn && !pausers.has(row.machine_id) && canPause(row),
          isLocalEnvOn,
          // 委任とミッションのセッションの AI には、グループを分けていることも、元のミッションがあることも見せない
          isOwnerLogin: principal.kind === "human",
          approvals_mark: marks.get(row.machine_id)?.(row.session_id),
          context_extension: isExtendable ? shownExtension(row, ctx.clock.epochMs()) : undefined,
          // 会話へ知らせた断りは、持ち主のログインにだけ返す（refusal-rules.md の「理由を出す相手」）
          refusals: principal.kind === "human" ? row.refusals : undefined,
          front_notices: frontNoticesOf(watches[index] ?? null, machines[index]!, row),
          carry: carries[index]?.get(row.session_id),
          carried: carried[index]?.get(row.session_id),
          carry_settled: settled[index]?.get(row.session_id),
        }),
      ),
    );
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };
}

export const listHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_containers.list": listHandler(deps),
});
