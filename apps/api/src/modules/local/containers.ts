import { type HeartbeatContainers, type HeartbeatQueue, type QueueOrderResult, type QueueOrderWanted, SESSION_NUMBER_ENTRIES_MAX, SESSION_PROJECT_REPOSITORIES_MAX, SESSION_PROJECT_SECRETS_MAX, type SessionDocumentPlace, type SessionInstruction, type SessionNumbersOf, type SessionPluginsOf, type SessionProjectOf, type SessionReport, type SharedDocumentPlace } from "@nd-factory/contracts/machine-endpoint";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { isSessionRun, NDF_UNFINISHED_RESULTS } from "@nd-factory/contracts/ndf-run";
import { PLUGINS_MAX, RESERVED_PLUGIN_NAMES } from "@nd-factory/contracts/plugins";
import { failureTitle, isEscalated, queueFailures, queueStops, strayStops } from "@nd-factory/contracts/queue-failures";
import { orderableItems, sameMembers, sameOrder } from "@nd-factory/contracts/queue-order";
import type { Triager } from "@nd-factory/contracts/triage";
import { sameValue } from "@nd-factory/contracts/row-codec";
import {
  branchName,
  type Consultation,
  type ContinueFrom,
  DISMISSED_RUNS_MAX,
  isPausedContainer,
  FAILURE_TEXT_MAX,
  type LocalInputRow,
  type MachineRow,
  missionBranch,
  QUEUE_REASON_MAX,
  type QueueRun,
  type QueueRunTarget,
  SESSION_CONTAINERS_MAX,
  SESSION_PROBLEM_TEXT_MAX,
  SESSION_SECRETS_MAX,
  sessionContainerCodec,
  sessionContainerKey,
  type SessionContainerRow,
  sessionQueueCodec,
  sessionQueueKey,
  type MachineStopMark,
  type SessionQueue,
  type SessionQueueRow,
  type UnsavedWork,
} from "@nd-factory/contracts/rows/local";
import { type ProjectRow, repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { PLUGIN_PREFIX, pluginCodec, type PluginScope } from "@nd-factory/contracts/rows/users";
import { toolLabelOf } from "@nd-factory/contracts/secret-tools";
import { isSelf } from "@nd-factory/core/auth";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import { type Id, newId, newIdempotencyKey, parseId } from "@nd-factory/core/ids";
import { redact } from "@nd-factory/core/redact";
import { approvalMarksOf } from "../decisions/waiting.ts";
import { stateOf } from "../machines/limits.ts";
import { isResting } from "../machines/machine-stops.ts";
import { supportsFeature } from "../machines/features.ts";
import { ownerNameColumn, readMachine, readOwnerMachines, teamEnabled, teamsUnchanged } from "../machines/rows.ts";
import { load, loadAll, loadProject, projectPk, repositoriesOf, workProjectOf } from "../projects/rows.ts";
import { accountSecretRows } from "../secrets/delivery.ts";
import { seatOf } from "../teams/seats-of.ts";
import { conversationLanguageOfUser, timeZoneOfUser } from "../users/profile.ts";
import type { LocalDeps } from "./index.ts";
import { hiddenContainers, isWorkSession, readContainers } from "./consultations.ts";
import { keepInputs, ownMachine, ownSession, readInputs, sharedOwnMachine, WAKE_WINDOW_MS } from "./inputs.ts";
import { type AskAudit, askConversationWrites, askedFailures, type AutoAsks, autoAskWrites, conversationOf, failureOfDigest, messageWrites, triagerOf } from "./queue-asks.ts";
import { ANY, isMovedAway, type ListedSessionRow, readContainerSessions, readSessions } from "./rows.ts";
import { legacyName, nameWrite, startedName } from "./session-names.ts";
import { backfillWrites, nextSessionNumber, readSessionNumber, sessionNumberWrite } from "./session-numbers.ts";
import { chooseClouds } from "./session-clouds.ts";
import { deletedWrites, purgeSession } from "./session-deletions.ts";
import { stillSeated } from "./session-givable.ts";
import { accountDigest, addedSecrets, chooseSecrets, clisFor, givenSecrets, secretsAfterChange, secretsGivenText, takesAccountSecrets, takesLiveSecrets, wantsSecrets } from "./session-secrets.ts";
import { continuedFrom } from "./session-handoffs.ts";
import { diffRefusal, readDiff } from "./consultation-diffs.ts";
import { canPause, type PauseKind, pausePatch, pauseStart, stateForRuntime } from "./session-pauses.ts";
import { afterRestartStop, isRestartCancelled, isRestarting, RESTART_CANCELLED, restartEnd, restartStart } from "./session-restarts.ts";
import { type HandItem, handoverOf, handoverToDeliver, interruptedHandover, withoutTexts } from "./handovers.ts";
import { materialsFor, materialsVisible } from "./consultation-materials.ts";
import { missionSender } from "./missions.ts";
import { markQueueViewed } from "./queue-views.ts";
import { EMPTY_LIST, readsOwnLocal } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";
import { type CarryAccess, carriedCopies, carryFor, carryMachinesOf, discardCarry, isMoveOn, usableCarries } from "./session-carries.ts";
import { cancelMove, failedMoveWrites, isAwaited, moveWrites, openSourceOf, retireTargetOf } from "./session-moves.ts";
import { whenFlagOn } from "../saas/index.ts";
import { shownExtension } from "./context-extensions.ts";
import type { EditorAccess } from "./editors.ts";
import { closeLinks } from "./relay-links.ts";

// セッションのコンテナ（#617）とセッションのキュー（#625）と、仕事のリポジトリの相談（#818）と、止まった実行の操作（#865・#974）と、名前の変更（#989）。持ち主の 12 の操作と、エンドポイント machine が照合の後に呼ぶ 5 つの部品。
// 操作は行に指示を残すだけで、コンテナはマシンの nd ランタイムが作る（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const STATE_MISMATCH = refuse(409, "state_mismatch");
const accepted = (row: Pick<SessionContainerRow, "session_id" | "state">, writes: readonly TransactItem[] = []): HandlerOutput => ({ result: { ok: true, item: { session_id: row.session_id, state: row.state } }, writes });

export const readContainer = async (db: Db, machineId: string, sessionId: string): Promise<SessionContainerRow | null> => (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: sessionId }), "local"))?.row ?? null;

// セッションのキューを残す長さ（秒）。セッションを削除すると、待たずに消す
const QUEUE_RETENTION_SECONDS = 30 * 86_400;

type Patch = Partial<Pick<SessionContainerRow, "state" | "step" | "problem" | "unsaved" | "generation" | "instruction" | "confirmed" | "team_id" | "repository_facts" | "secret_ids" | "account_secrets_seen" | "secrets_revision" | "secrets_revised_at" | "secrets_placed" | "secrets_noticed" | "live_secrets" | "project_image" | "docker_problem" | "clouds" | "push" | "handover" | "continued_run" | "dismissed_runs" | "dismissed_items" | "escalated_failures" | "failure_due" | "queue_order" | "queue_adds" | "resumed_at" | "restart_at" | "fell_at" | "standby_at" | "paused_at" | "unpaused_at" | "force" | "stop_left" | "stopped_local_env" | "context_extension" | "consultation" | "first_message" | "first_message_from" | "moving_to" | "moved_to" | "moved_from" | "carried" | "carry_settled">>;

// 読んだ版を条件に書き換える。並んだ 2 つの指示の片方だけが通る。removes は消す欄
// 会話が終わる状態になるときは、延長の待ちも消す（一時停止では残す）。再開した後の会話に、前の会話の待ちを見せない
export const patched = (row: SessionContainerRow, patch: Patch, now: string, removes: readonly (keyof Patch)[] = []): TransactItem => ({
  table: "local",
  op: "update",
  key: sessionContainerKey(row),
  update: [...Object.entries({ ...patch, updated_at: now }).map(([path, value]) => ({ kind: "set" as const, path, value })), ...[...removes, ...(row.context_extension !== undefined && patch.state !== undefined && patch.state !== "running" && !isPausedContainer({ state: patch.state }) ? ["context_extension" as const] : [])].map((path) => ({ kind: "remove" as const, path })), { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
  onConflict: "state_mismatch",
  ...(patch.state === undefined || patch.state === row.state ? {} : { stateChange: { from: row.state, to: patch.state } }),
});

// マシンへの新しい指示。前の世代の知らせは、この後は受けない
function instruct(row: SessionContainerRow, patch: Required<Pick<Patch, "state" | "step" | "instruction">> & Pick<Patch, "confirmed" | "team_id" | "secret_ids" | "clouds" | "push" | "handover" | "continued_run" | "resumed_at" | "restart_at" | "force" | "problem">, now: string): HandlerOutput {
  // push の間に別の指示を出すと、push の知らせは受けない。終わっていても、同じコミットの push はやり直せる
  const interrupted = row.instruction === "push" && row.push !== undefined ? { push: { ...row.push, state: "failed" as const, problem: { code: "push_failed" as const, text: "" } } } : {};
  const run = row.instruction === "run" && row.continued_run !== undefined ? { continued_run: { ...row.continued_run, state: "failed" as const, problem: { code: "run_not_started" as const, text: "" }, at: now } } : {};
  // 渡す Issue の間に別の指示を出すと、渡す文を消し、もう渡さない。渡した後なら、作ったかを確かめられないと残す
  const handed = interruptedHandover(row);
  const cut = handed === null ? {} : { handover: handed };
  const next = { ...interrupted, ...run, ...cut, problem: null, unsaved: null, confirmed: null, generation: row.generation + 1, ...patch };
  // 再起動の途中に別の指示（停止・削除など）を出したら、止まった後に再開しない。強制の印は、強制でない指示で消す
  // 前に止めたときの支度の残りは、次の指示で消す
  // 別の PC へ移す準備の印は、次の指示で消す（移す先は、もう動かしてよい行に替われない）
  // 待機モードの印は、次の指示で消す（再開の手順がコンテナの中の印を消し、nd ランタイムが知らせ直す）
  const removes: (keyof Patch)[] = [...(row.restart_at !== undefined && patch.restart_at === undefined ? ["restart_at" as const] : []), ...(row.force !== undefined && patch.force === undefined ? ["force" as const] : []), ...(row.stop_left === undefined ? [] : ["stop_left" as const]), ...(row.stopped_local_env === undefined ? [] : ["stopped_local_env" as const]), ...(row.standby_at === undefined ? [] : ["standby_at" as const]), ...(row.fell_at === undefined ? [] : ["fell_at" as const]), ...(row.moving_to === undefined ? [] : ["moving_to" as const])];
  const kept = Object.fromEntries(Object.entries(row).filter(([key]) => !(removes as string[]).includes(key))) as SessionContainerRow;
  return accepted({ ...kept, ...next }, [patched(row, next, now, removes)]);
}

// 使ってよいリポジトリ。持ち主が今席を持ち、このマシンで使用するチームの、プロジェクトに登録したものだけ
type AllowedProject = { readonly teamId: string; readonly project: ProjectRow };
type AllowedRepository = AllowedProject & { readonly repository: RepositoryRow };
type Refusal = { readonly status: number; readonly reason: string };
export async function allowedProject(db: Db, machine: Pick<MachineRow, "user_id" | "enabled_team_ids">, projectId: string): Promise<AllowedProject | Refusal> {
  const project = await loadProject(db, projectId);
  const teamId = project?.row.current_team_id;
  if (project === null || teamId === undefined || (await seatOf(db, teamId as Id<"team">, machine.user_id as Id<"usr">)) === null) return { status: 404, reason: "not_found" };
  if (project.row.transfer_in_progress !== undefined) return { status: 409, reason: "project_transfer_in_progress" };
  if (!teamEnabled(machine, teamId)) return { status: 409, reason: "team_not_enabled" };
  return { teamId, project: project.row };
}
export async function allowedRepository(db: Db, machine: Pick<MachineRow, "user_id" | "enabled_team_ids">, projectId: string, repository: string): Promise<AllowedRepository | Refusal> {
  const allowed = await allowedProject(db, machine, projectId);
  if ("reason" in allowed) return allowed;
  const registered = (await loadAll(db, repositoryCodec, projectPk(projectId), "REPO#")).find((r) => r.row.github_repo.toLowerCase() === repository.toLowerCase());
  return registered === undefined ? { status: 409, reason: "repo_not_in_project" } : { ...allowed, repository: registered.row };
}

type Startable = { readonly teamId: string; readonly repository: RepositoryRow; readonly project: ProjectRow; readonly checks: readonly TransactItem[] };

// 始める・再開するときの照らしに要るもの。マシンの要求の処理からも通す
type CheckContext = Pick<HandlerContext, "db" | "clock">;

// 始める・再開するときの照らし。
// 確定のときも同じであることを、トランザクションの条件にする。projectVersion を渡すと、並んだ 2 つの開始の片方だけが通る
async function startable(ctx: CheckContext, machine: MachineRow, projectId: string, repository: string, projectVersion?: number): Promise<Startable | HandlerOutput> {
  const allowed = await allowedRepository(ctx.db, machine, projectId, repository);
  if ("reason" in allowed) return refuse(allowed.status, allowed.reason);
  const { teamId } = allowed;
  // 休ませている PC は、つながっていなくても、戻せば始められる
  if (isResting(machine)) return refuse(409, "machine_stopped");
  if (stateOf(machine, ctx.clock.epochMs()) !== "online" || machine.paused === true || machine.containers !== "ready") return refuse(409, "containers_unavailable");
  return {
    teamId,
    repository: allowed.repository,
    project: allowed.project,
    checks: [
      // 版を上げて、プロジェクトを永久にアーカイブする操作と並んで通らないようにする（アーカイブする側は、動いているセッションを数えた後の版を条件にする）
      { table: "projects", op: "update", key: { pk: projectPk(projectId), sk: "PROJECT" }, update: [{ kind: "increment", path: "version", by: 1 }], condition: cond.and(cond.eq("current_team_id", teamId), cond.notExists("transfer_in_progress"), ...(projectVersion === undefined ? [] : [cond.eq("version", projectVersion)])), onConflict: "rebuild" },
      // 登録の解除と並んで始めない（解除の後に、誰も受け取らない指示を残さない）
      { table: "local", op: "check", key: { pk: `USER#${machine.user_id}`, sk: `MACHINE#${machine.machine_id}` }, condition: cond.and(cond.eq("state", "online"), teamsUnchanged(machine)), onConflict: "rebuild" },
    ],
  };
}

// 連携の「いつも渡す」を、このリポジトリで渡してよいか。分からなければ公開とみなす
const privateCheck = (deps: LocalDeps, repository: RepositoryRow) => async (): Promise<boolean> => (await deps.isPrivateRepository?.(repository)) === true;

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

// セッション 1 つの、最後に届いたキュー。まだ届いていないか期限を過ぎていれば null
export async function readQueue(db: Db, machineId: string, sessionId: string, nowMs: number): Promise<SessionQueueRow | null> {
  const row = (await load<SessionQueueRow>(db, sessionQueueCodec, sessionQueueKey({ machine_id: machineId, session_id: sessionId }), "local"))?.row ?? null;
  return row === null || row.expire_at * 1000 <= nowMs ? null : row;
}

// 自分のマシンの 1 つのセッションのキュー。ほかのセッションの行は読まない。まだ届いていないか期限を過ぎていれば空
// run は、フロントが詳細を開いている実行。人が読んだときだけ残し、nd ランタイムにその 1 件の工程ごとの経過を読むよう頼む（#1371）
const queuesListHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const item = raw as { readonly machine_id: string; readonly session_id: string; readonly run?: QueueRunTarget };
  // フロントは、すべてのセッションの分を 1 回の要求で読む
  const own = await ownSession(ctx, item, sharedOwnMachine);
  if (own === null) return EMPTY_LIST;
  const { machine, sessionId } = own;
  const nowMs = ctx.clock.epochMs();
  if (isSelf(ctx.principal) && item.run !== undefined) await markQueueViewed(ctx.db, machine.machine_id, sessionId, item.run, nowMs, deps.log);
  const row = await readQueue(ctx.db, machine.machine_id, sessionId, nowMs);
  if (row === null) return EMPTY_LIST;
  const triage = await failureTriageOf(ctx.db, machine.machine_id as Id<"mch">, row, nowMs);
  return { result: { ok: true, items: [{ machine_id: row.machine_id, session_id: row.session_id, queue: row.queue, received_at: row.received_at, ...triage }], next_cursor: null }, writes: [] };
};

// キューの失敗の捌き（#1507）。会話へ頼んだ失敗・今捌ける会話の役・捌く者が人へ回した失敗。失敗が無ければ、会話と会話への文を読まない
async function failureTriageOf(db: Db, machineId: Id<"mch">, { session_id, queue }: SessionQueueRow, nowMs: number) {
  const stops = queueStops(queue, nowMs);
  if (stops.length === 0) return { asked: [] };
  const [container, sessions, inputs] = await Promise.all([load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id }), "local"), readContainerSessions(db, machineId, [session_id]), readInputs(db, machineId, nowMs, false)]);
  const escalated = (container?.row.escalated_failures ?? []).filter((e) => stops.some((s) => s.repo === e.repo && s.name === e.name && s.reason === e.reason && isEscalated(s.since, e.at)));
  return { asked: askedFailures(session_id, stops, inputs, sessions), triager: container === null ? null : triagerOf(container.row, sessions, nowMs), escalated };
}

/**
 * 捌く者がキューの失敗を人へ回した（#1507）。理由と人がすることを、セッションのコンテナの行に残す。同じ失敗への前の印は置き換える。
 * 要約値が指す失敗が今のキューに無ければ null。by は返した者（頼んだ会話の役。分からなければ今捌ける役）
 */
export async function escalateFailure(
  db: Db,
  machineId: Id<"mch">,
  { container_id, digest, reason, todo }: { readonly container_id: string; readonly digest: string; readonly reason: string; readonly todo: string },
  nowMs: number,
  audit: (by: Triager) => TransactItem,
): Promise<{ readonly written: boolean; readonly by: Triager; readonly title: string; readonly repository: string } | null> {
  const container = (await load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: container_id }), "local"))?.row ?? null;
  const queue = container === null ? null : await readQueue(db, machineId, container_id, nowMs);
  const fact = queue === null ? null : failureOfDigest(queue.queue, digest, nowMs);
  if (container === null || fact === null) return null;
  const [sessions, inputs] = await Promise.all([readSessions(db, machineId), readInputs(db, machineId, nowMs)]);
  const by = askedFailures(container_id, [fact], inputs, sessions)[0]?.asks.at(-1)?.by ?? triagerOf(container, sessions, nowMs) ?? "organizer";
  const at = new Date(nowMs).toISOString();
  const rest = (container.escalated_failures ?? []).filter((e) => e.repo !== fact.repo || e.name !== fact.name);
  // 会話の AI が書いた文なので、伏せ字を通す
  const clean = (text: string): string => [...(redact(text) as string)].slice(0, FAILURE_TEXT_MAX).join("");
  const escalated = { repo: fact.repo, name: fact.name, reason: fact.reason, why: clean(reason), todo: clean(todo), at, kind: "escalated" as const };
  const { ok } = await writeAtomically(db, [patched(container, { escalated_failures: [...rest, escalated].slice(-DISMISSED_RUNS_MAX) }, at), audit(by)]);
  return { written: ok, by, title: failureTitle(fact), repository: container.repository };
}

type CreateItem = { readonly project_id: string; readonly machine_id: string; readonly repository: string; readonly branch?: string; readonly name?: string; readonly secret_ids?: readonly string[]; readonly clouds?: readonly CloudName[]; readonly continue_from?: ContinueFrom; readonly first_message?: string };

const createHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const item = raw as CreateItem;
  const machine = await ownMachine(ctx, item.machine_id);
  if (machine === null) return NOT_FOUND;
  const can = await startable(ctx, machine, item.project_id, item.repository);
  if ("result" in can) return can;
  const secrets = await chooseSecrets(ctx.db, { userId: machine.user_id, projectId: item.project_id, teamId: can.teamId }, can.repository, item.secret_ids, deps.isPrivateRepository);
  if (!secrets.ok) return refuse(409, secrets.reason);
  const clouds = await chooseClouds(can.project, item.clouds, privateCheck(deps, can.repository));
  if (!clouds.ok) return refuse(409, clouds.reason);
  const continued = item.continue_from === undefined ? null : await continueWrites(ctx, machine, can, item.project_id, item.continue_from);
  if (continued !== null && "result" in continued) return continued;
  const sender = await missionSender(ctx);
  if (sender === null) return NOT_FOUND;
  const added = await addContainer(ctx, machine, can, { project_id: item.project_id, branch: item.branch ?? null, ...(item.name === undefined ? {} : { name: item.name }), ...(secrets.ids.length === 0 ? {} : { secret_ids: secrets.ids }), ...(clouds.clouds.length === 0 ? {} : { clouds: clouds.clouds }), ...(item.continue_from === undefined ? {} : { continue_from: item.continue_from }), ...(item.first_message === undefined ? {} : { first_message: item.first_message, ...(sender.from_session === undefined ? {} : { first_message_from: sender.from_session }) }) });
  return added.result.ok && continued !== null ? { ...added, writes: [...added.writes, ...continued] } : added;
};

// 前のセッションから続ける（#1162）。選んだ文書の写しが確定まで残っていることの条件と、前のセッションが準備の途中か動いていれば、
// 新しいセッションの行と同じトランザクションで残す停止の指示。止め方は今の停止と同じで、前のセッションは消さない
async function continueWrites(ctx: HandlerContext, machine: MachineRow, can: Startable, projectId: string, from: ContinueFrom): Promise<readonly TransactItem[] | HandlerOutput> {
  if (!supportsFeature(machine, "handoff")) return refuse(409, "runtime_outdated");
  const found = await continuedFrom(ctx.db, machine.user_id, { projectId, teamId: can.teamId, repository: can.repository.github_repo }, from, ctx.clock.epochMs());
  if (found === null) return refuse(409, "handoff_not_found");
  return [found.check, ...(isActive(found.session) ? stopWrites(found.session, ctx.clock.iso()) : [])];
}

// 行を作り、マシンへ始める指示を残す。短いセッション ID を 1 つ付ける（並んだ採番に外れたら、読み直して組み直す）。
// 名前を決めずに始めたら、リポジトリの名前と始めた時刻（持ち主の時刻帯）を名前にする
async function addContainer(ctx: HandlerContext, machine: MachineRow, can: Startable, over: Pick<SessionContainerRow, "project_id" | "branch" | "name" | "consultation" | "secret_ids" | "account_secrets_seen" | "clouds" | "continue_from" | "first_message" | "first_message_from">): Promise<HandlerOutput> {
  if ((await readContainers(ctx.db, machine.machine_id)).length >= SESSION_CONTAINERS_MAX) return refuse(409, "session_containers_full");
  const numbered = await readSessionNumber(ctx.db, machine.user_id);
  const shortId = nextSessionNumber(numbered);
  const now = ctx.clock.iso();
  const name = over.name ?? startedName(can.repository.github_repo, now, await timeZoneOfUser(ctx.db, machine.user_id));
  const sessionId = newId("ses", ctx.clock);
  const row: Omit<SessionContainerRow, "incarnation" | "schema_version"> = {
    version: 1,
    machine_id: machine.machine_id,
    session_id: sessionId,
    team_id: can.teamId,
    // GitHub の綴りにそろえる
    repository: can.repository.github_repo,
    ...over,
    // ミッションのセッションは、セッションごとのブランチで進める（ほかのセッションと同時に既定のブランチへ進めても、互いを上書きしない）
    ...(over.consultation?.mission === true ? { branch: missionBranch(sessionId) } : {}),
    name,
    short_id: shortId,
    state: "preparing",
    step: "image",
    problem: null,
    unsaved: null,
    generation: 1,
    instruction: "start",
    confirmed: null,
    created_at: now,
    updated_at: now,
  };
  return accepted(row, [putIfAbsent({ table: "local", item: rowToCreate(sessionContainerCodec, row), onConflict: "fail" }), sessionNumberWrite(machine.user_id, numbered, shortId, "rebuild"), ...can.checks]);
}

// name は、名前の変更では新しい名前、キューの項目の操作では項目の名前
type ChangeItem = { readonly materials?: readonly string[]; readonly confirmed?: UnsavedWork; readonly force?: true; readonly commit?: string; readonly secret_ids?: readonly string[]; readonly clouds?: readonly CloudName[]; readonly issue?: number; readonly updated_at?: string; readonly repo?: string; readonly name?: string; readonly reason?: string | null; readonly names?: readonly string[]; readonly to_machine_id?: string };
type Change = (row: SessionContainerRow, ctx: HandlerContext, machine: MachineRow, item: ChangeItem) => HandlerOutput | Promise<HandlerOutput>;

// 今あるコンテナ 1 つへの指示。同じ指示の 2 回目は、何も書かずに今の状態を返す
const changeHandler =
  (change: Change): Handler =>
  async (raw, ctx) => {
    const item = raw as ChangeItem & { readonly machine_id: string; readonly session_id: string };
    const machine = await ownMachine(ctx, item.machine_id);
    const sessionId = parseId("ses", item.session_id);
    const row = machine === null || sessionId === null ? null : await readContainer(ctx.db, machine.machine_id, sessionId);
    return machine === null || row === null ? NOT_FOUND : change(row, ctx, machine, item);
  };

// force は強制停止（区切りを待たずに止める。session-restarts.md の「止める前の支度と強制」）
const forced = (force: true | undefined): Pick<Patch, "force"> => (force === true ? { force } : {});

const stop = (row: SessionContainerRow, now: string, force?: true): HandlerOutput => {
  if (row.state === "deleting") return STATE_MISMATCH;
  if (row.state === "moved") return accepted(row);
  // 再起動の途中に停止を押したら、止めるだけにして再開しない。取りやめたことは、止まった後も理由として残す
  const cancelled = isRestarting(row) || isRestartCancelled(row) ? { problem: RESTART_CANCELLED } : {};
  // 支度の途中に強制停止を押したら、強制に切り替える（session-restarts.md の「支度の進みと切り替え」）。再起動の途中なら、再開もしない
  if (row.state === "stopping" && force === true && row.force !== true) return instruct(row, { state: "stopping", step: "stop", instruction: "stop", force, ...cancelled }, now);
  if (isRestarting(row)) return accepted(row, [patched(row, cancelled, now, ["restart_at"])]);
  if (row.state === "stopping" || row.state === "stopped") return accepted(row);
  return instruct(row, { state: "stopping", step: "stop", instruction: "stop", ...forced(force) }, now);
};

/** 止める書き込み。もう止めているか消しているセッションには書かない */
export const stopWrites = (row: SessionContainerRow, now: string): readonly TransactItem[] => stop(row, now).writes;

const isActive = (row: SessionContainerRow): boolean => row.state === "preparing" || row.state === "resuming" || row.state === "running" || isPausedContainer(row);

// このマシンで動いているか準備しているか、一時停止しているセッションの数
export const countActiveContainers = async (db: Db, machineId: string): Promise<number> => (await readContainers(db, machineId)).filter(isActive).length;

// オフにしたチームの、動いているか準備しているセッションを止める書き込み
export async function stopTeamContainers(ctx: HandlerContext, machineId: string, teamId: string): Promise<readonly TransactItem[]> {
  const rows = (await readContainers(ctx.db, machineId)).filter((row) => row.team_id === teamId && isActive(row));
  return rows.flatMap((row) => stopWrites(row, ctx.clock.iso()));
}

// 相談を始める・再開する・push してよいか。前の版の nd ランタイムは、相談のコンテナに GitHub のログインを渡してしまう。
// 差分を送らない版では、人が差分を読めず、読んだ差分の元と GitHub の先端を照らさずに push してしまう
// 材料を選んだ相談は、写しを作れない版では始めない（選んだ材料が黙って落ちる）
function consultationRefused(machine: MachineRow, materials: readonly string[] = []): HandlerOutput | null {
  if (!supportsFeature(machine, "consultation") || !supportsFeature(machine, "consultation_diff")) return refuse(409, "runtime_outdated");
  if (materials.length > 0 && !supportsFeature(machine, "consultation_materials")) return refuse(409, "runtime_outdated");
  return null;
}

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
  // ミッションのセッションには、選ばなくても本人のアカウントのものがすべて渡る。それ以外のシークレットとクラウドの証明は相談に渡さず、選んだ値が黙って落ちないよう断る
  const account = row.consultation?.mission === true && (item.secret_ids?.length ?? 0) > 0 ? await accountSecretRows(ctx.db, machine.user_id) : [];
  if (row.consultation !== undefined && ((item.secret_ids ?? []).some((id) => !account.some((secret) => secret.secret_id === id)) || (item.clouds?.length ?? 0) > 0)) return STATE_MISMATCH;
  const secrets = await chooseSecrets(ctx.db, { userId: machine.user_id, projectId: row.project_id, teamId: can.teamId }, can.repository, row.consultation === undefined ? item.secret_ids : [], deps.isPrivateRepository);
  if (!secrets.ok) return refuse(409, secrets.reason);
  const clouds = row.consultation === undefined ? await chooseClouds(can.project, item.clouds, privateCheck(deps, can.repository)) : { ok: true as const, clouds: [] };
  if (!clouds.ok) return refuse(409, clouds.reason);
  return { can, secretIds: secrets.ids, clouds: clouds.clouds };
}

const resume = (deps: LocalDeps): Change => async (row, ctx, machine, item) => {
  if (item.to_machine_id !== undefined && item.to_machine_id !== row.machine_id) return await startMove(deps, row, ctx, item, item.to_machine_id);
  if (row.state === "stopping") return await cancelStop(deps, row, ctx, machine);
  if (row.state === "deleting" || row.state === "moved") return STATE_MISMATCH;
  if (row.state !== "stopped" && row.state !== "failed") return accepted(row);
  return await startAgain(deps, row, ctx, machine, item);
};

// 停止中のセッションを、自分の別の PC で再開する（docs/nd-factory/session-move.md）。移す先の PC で再開と同じ照らしを通し、渡す組は選ばなければ今の組を写す。
// 元の行は、移す先が起こしてよいかを確かめるまで停止中のままで、元の PC で再開すると取りやめになる
async function startMove(deps: LocalDeps, row: SessionContainerRow, ctx: HandlerContext, item: ChangeItem, to: string): Promise<HandlerOutput> {
  const target = await ownMachine(ctx, to);
  if (target === null) return NOT_FOUND;
  const rows = await readContainers(ctx.db, target.machine_id);
  const before = rows.find((r) => r.session_id === row.session_id);
  // 同じ指示の 2 回目
  if (row.moving_to === target.machine_id && before !== undefined) return accepted(before);
  if (row.state !== "stopped" || row.instruction !== null || row.moving_to !== undefined || (await openSourceOf(ctx.db, row)) !== null) return STATE_MISMATCH;
  // 移す先に行が残っていてよいのは、前に移してきて、もう動いていないものだけ
  if (before !== undefined && (before.state !== "moved" || before.instruction !== null)) return STATE_MISMATCH;
  if (!supportsFeature(target, "session_move")) return refuse(409, "runtime_outdated");
  if (before === undefined && rows.length >= SESSION_CONTAINERS_MAX) return refuse(409, "session_containers_full");
  const carry = await carryFor(ctx.db, row, target, ctx.clock.epochMs());
  if (typeof carry === "string") return refuse(409, carry);
  const checked = await resumable(deps, ctx, target, row, { secret_ids: item.secret_ids ?? row.secret_ids ?? [], clouds: item.clouds ?? row.clouds ?? [] });
  if ("result" in checked) return checked;
  const moved = moveWrites(row, target, before, { team_id: checked.can.teamId, secret_ids: [...checked.secretIds], clouds: [...checked.clouds], carried: { created_at: carry.created_at, omitted: carry.omitted } }, ctx.clock.iso());
  return accepted(moved.row, [...moved.writes, ...checked.can.checks]);
}

// 確定する指示なら、再開用のコピーの行を一緒に消し、確定した後に置き場の中身を消す（session-move.md の「置き場と消える時」）
async function discardingCarry(deps: LocalDeps, db: Db, out: HandlerOutput, machineIds: readonly string[], sessionId: string): Promise<HandlerOutput> {
  if (!out.result.ok || out.writes.length === 0) return out;
  const { writes, remove } = await discardCarry(deps.carries, db, machineIds, sessionId);
  return {
    ...out,
    writes: [...out.writes, ...writes],
    afterCommit: async () => {
      await remove();
      await out.afterCommit?.();
    },
  };
}

// 止まっているセッションを、照らしを通して始める指示に替える。別の PC へ移す準備の途中なら、取りやめる。前に作ったコピーは消し、古い中身で続けさせない
async function startAgain(deps: LocalDeps, row: SessionContainerRow, ctx: CheckContext, machine: MachineRow, item: ChangeItem): Promise<HandlerOutput> {
  const checked = await resumable(deps, ctx, machine, row, item);
  if ("result" in checked) return checked;
  const { can } = checked;
  // 止めている間にプロジェクトのチームが移ることがある
  const now = ctx.clock.iso();
  // 相談を再開するときに選び直した材料
  const consultation = row.consultation === undefined || item.materials === undefined ? {} : { consultation: { ...withoutMaterials(row.consultation), ...(item.materials.length === 0 ? {} : { materials: [...item.materials] }) } };
  const out = instruct(row, { state: "resuming", step: "image", instruction: "start", team_id: can.teamId, secret_ids: [...checked.secretIds], clouds: [...checked.clouds], resumed_at: now, ...consultation, ...(await accountSeen(ctx.db, machine.user_id, row.consultation)) }, now);
  return await discardingCarry(deps, ctx.db, { ...out, writes: [...out.writes, ...(await retireTargetOf(ctx.db, row, now)), ...can.checks] }, [row.machine_id], row.session_id);
}

// 止める途中（支度の間）の取りやめ（session-restarts.md の「支度の進みと切り替え」）。再起動と同じく、再開の照らしを今渡している組のまま通し、
// 始める指示に替える。nd ランタイムは支度を打ち切り、動いているコンテナで始め直す（区切ったキューと実行は続きから進む）。もう止まっていれば再開になる
async function cancelStop(deps: LocalDeps, row: SessionContainerRow, ctx: HandlerContext, machine: MachineRow): Promise<HandlerOutput> {
  const checked = await resumable(deps, ctx, machine, row, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
  if ("result" in checked) return checked;
  const now = ctx.clock.iso();
  const out = instruct(row, { state: "resuming", step: "image", instruction: "start", team_id: checked.can.teamId, resumed_at: now }, now);
  return { ...out, writes: [...out.writes, ...checked.can.checks] };
}

// 再起動（#1494。session-containers.md の「再起動」）。止める前に再開と同じ照らしを、今渡している組のまま通し、断るものは止めずに断る。
// 停止の指示と再起動の印（restart_at）を残し、止まった知らせを受けたら API が再開を指示する。フロントを閉じても、nd ランタイムが起き直しても続く
const restart = (deps: LocalDeps): Change => async (row, ctx, machine, item) => {
  const start = restartStart(row);
  // 支度の途中に強制再起動を押したら、再開の印を残したまま強制に切り替える
  if (start === "restarting" && item.force === true && row.force !== true) return instruct(row, { state: "stopping", step: "stop", instruction: "stop", restart_at: row.restart_at ?? ctx.clock.iso(), force: true }, ctx.clock.iso());
  if (start === "restarting") return accepted(row);
  if (start === "refused") return STATE_MISMATCH;
  const checked = await resumable(deps, ctx, machine, row, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
  if ("result" in checked) return checked;
  const now = ctx.clock.iso();
  const out = instruct(row, { state: "stopping", step: "stop", instruction: "stop", restart_at: now, ...forced(item.force) }, now);
  return { ...out, writes: [...out.writes, ...checked.can.checks] };
};

// 一時停止と、そこからの再開（docs/nd-factory/session-pause.md）。停止と違って区切らず、つないでいるエディターとターミナルも切らない。
// 残っている渡す前の入力は、一時停止の間に期限を過ぎて消えないよう、期限を延ばす
const pauseOrUnpause = (kind: PauseKind): Change => async (row, ctx, machine) => {
  const start = pauseStart(row, kind);
  if (start === "same") return accepted(row);
  if (start === "refused") return STATE_MISMATCH;
  if (!supportsFeature(machine, "pause")) return refuse(409, "runtime_outdated");
  const patch = pausePatch(row, kind, ctx.clock.iso());
  return accepted({ ...row, ...patch }, [patched(row, patch, ctx.clock.iso()), ...(kind === "pause" ? await keepInputs(ctx.db, row, ctx.clock.epochMs()) : [])]);
};

const whenPauseOn = (deps: LocalDeps, kind: PauseKind): Handler => whenFlagOn(deps.flags ?? { isOn: async () => false }, "session_pause", changeHandler(pauseOrUnpause(kind)));

// ミッションのセッションを始める・再開するときに行に残す、アカウントのシークレットの一覧の要約値。動いた後のハートビートが、ここからの変更を見つける
const accountSeen = async (db: Db, userId: string, consultation: Consultation | undefined): Promise<Pick<Patch, "account_secrets_seen">> =>
  consultation?.mission === true ? { account_secrets_seen: accountDigest(await accountSecretRows(db, userId)) } : {};

// 渡す組（選んだ ID か、アカウントの一覧の要約値）を替えて版を上げる。次のハートビートで、今の組のすべてを届け直す
const revisedSecrets = (row: SessionContainerRow, given: Pick<Patch, "secret_ids" | "account_secrets_seen">, now: string): TransactItem => patched(row, { ...given, secrets_revision: (row.secrets_revision ?? 0) + 1, secrets_revised_at: now }, now);

// 動いているセッションへシークレットを後から足す（docs/nd-factory/detail/secrets.md の「渡す操作」）。判定は始めるときの chooseSecrets をそのまま通す。
// 始めた後にほかのチームへ移したプロジェクトは、あることを見せないよう、無いときと同じに断る。もう渡している ID だけなら何も書かない
const give = (deps: LocalDeps): Change => async (row, ctx, machine, item) => {
  // 一時停止の間に渡したものは、再開した後に届く
  if ((row.state !== "running" && !isPausedContainer(row)) || row.consultation !== undefined) return STATE_MISMATCH;
  const allowed = await allowedRepository(ctx.db, machine, row.project_id, row.repository);
  if ("reason" in allowed) return refuse(allowed.status, allowed.reason);
  if (allowed.teamId !== row.team_id) return NOT_FOUND;
  const given = row.secret_ids ?? [];
  const asked = (item.secret_ids ?? []).filter((id) => !given.includes(id));
  if (asked.length === 0) return accepted(row);
  const chosen = await chooseSecrets(ctx.db, { userId: machine.user_id, projectId: row.project_id, teamId: allowed.teamId }, allowed.repository, asked, deps.isPrivateRepository);
  if (!chosen.ok) return refuse(409, chosen.reason);
  const ids = [...given, ...chosen.ids];
  if (ids.length > SESSION_SECRETS_MAX) return refuse(409, "too_many_secrets");
  return accepted(row, [revisedSecrets(row, { secret_ids: ids }, ctx.clock.iso())]);
};

type ConsultItem = { readonly project_id: string; readonly theme_id?: string; readonly name?: string; readonly machine_id: string; readonly folder?: string; readonly materials?: readonly string[] };

/** 相談の印から、選んだ材料を除いたもの */
const withoutMaterials = ({ materials: _materials, ...rest }: Consultation): Consultation => rest;

// テーマの相談を始める。どのマシンかにあれば、それを再開して返す。仕事のリポジトリでないプロジェクトは、無いときと同じに断る。
// テーマを指さなければ、ミッションのセッションをいつも新しく始める（docs/nd-factory/mission-work.md の「セッションとしてのミッションモード」）。
// ブランチは選ばせず、既定のブランチから mission/<セッションの ID> を起こす。ミッションのセッションを扱えない版のマシンでは始めない
const consultHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ConsultItem;
    const machine = await ownMachine(ctx, item.machine_id);
    // 先に版を読む。並んで始まった相談があれば、確定の条件に外れて読み直す
    const work = machine === null ? null : await workProjectOf(ctx.db, machine.user_id);
    if (machine === null || work?.row.project_id !== item.project_id) return NOT_FOUND;
    // 見えないプロジェクトは、あることを知らせないよう、無いときと同じに断る
    if (item.materials !== undefined && !(await materialsVisible(ctx.db, machine.user_id, item.project_id, item.materials))) return NOT_FOUND;
    const themeId = item.theme_id;
    if (themeId !== undefined) {
      for (const own of (await readOwnerMachines(ctx.db, machine.user_id as Id<"usr">)).filter((m) => m.state !== "deleted")) {
        const row = (await readContainers(ctx.db, own.machine_id)).find((r) => r.consultation?.theme_id === themeId && r.project_id === item.project_id && !isMovedAway(r) && r.moving_to === undefined);
        if (row !== undefined) return resume(deps)(row, ctx, own, item.materials === undefined ? {} : { materials: item.materials });
      }
    } else if (!supportsFeature(machine, "mission")) return refuse(409, "runtime_outdated");
    const primary = (await repositoriesOf(ctx.db, item.project_id)).find((r) => r.row.primary);
    if (primary === undefined) return refuse(409, "repo_not_in_project");
    // 文書を読むブランチで相談する。決めていなければ、リポジトリの既定のブランチ。ミッションのセッションは、始めるときにセッションのブランチに替える
    const branch = branchName.nullable().safeParse(themeId === undefined ? null : (primary.row.doc_branch ?? null));
    if (!branch.success) return refuse(409, "version_not_found");
    const can = await startable(ctx, machine, item.project_id, primary.row.github_repo, work.row.version);
    if ("result" in can) return can;
    const materials = item.materials ?? [];
    const theme = themeId === undefined ? { theme_id: newId("thm", ctx.clock), mission: true as const } : { theme_id: themeId };
    return consultationRefused(machine, materials) ?? addContainer(ctx, machine, can, { project_id: item.project_id, branch: branch.data, ...(item.name === undefined ? {} : { name: item.name }), ...(await accountSeen(ctx.db, machine.user_id, theme)), consultation: { ...theme, ...(item.folder === undefined ? {} : { folder: item.folder }), ...(materials.length === 0 ? {} : { materials: [...materials] }) } });
  };

// 人が確かめたコミットを push する指示を残す。動いている相談だけが受ける。人が読んだのは最後に届いた差分なので、そのコミットと違えば読み直しを求め、
// GitHub のブランチが先へ進んでいれば、取り込んで作り直すまで書かない。nd ランタイムは、GitHub の先端が差分の元と同じときだけ push する
const push: Change = async (row, ctx, machine, { commit }) => {
  if (row.consultation === undefined || commit === undefined) return NOT_FOUND;
  if (row.instruction === "push" && row.push?.commit === commit) return accepted(row);
  if (row.state !== "running" || row.instruction !== null) return STATE_MISMATCH;
  const diff = await readDiff(ctx.db, row.machine_id, row.session_id, ctx.clock.epochMs());
  const changed = diffRefusal(diff, commit);
  if (changed !== null || diff === null) return refuse(409, changed ?? "diff_changed");
  const can = await startable(ctx, machine, row.project_id, row.repository);
  if ("result" in can) return can;
  const refused = consultationRefused(machine);
  if (refused !== null) return refused;
  const out = instruct(row, { state: "running", step: "push", instruction: "push", push: { commit, base: diff.diff.base, state: "pushing", problem: null } }, ctx.clock.iso());
  return { ...out, writes: [...out.writes, ...can.checks] };
};

// 人が読んだ文を、既存のプロジェクトの Issue にする指示を残す。動いている相談だけが受ける（work-repository.md の「既存のプロジェクトへ伝える」）
const hand = (deps: LocalDeps): Change => async (row, ctx, machine, item) => {
  if (row.consultation === undefined) return NOT_FOUND;
  if (row.state !== "running" || row.instruction !== null) return STATE_MISMATCH;
  const handover = await handoverOf(deps, ctx, row, machine, item as unknown as HandItem);
  if ("reason" in handover) return refuse(handover.status, handover.reason);
  return instruct(row, { state: "running", step: "hand", instruction: "hand", handover }, ctx.clock.iso());
};

/**
 * 計画・キュー・設定の取り込みなど、開発のセッションだけの操作を断る答え。受けてよければ null。テーマの相談は、開発の工程を流さないので、無いときと同じに断る。
 * ミッションのセッションは、開発のセッションと同じ始め方を通す版の nd ランタイムのマシンにあるときだけ受ける（docs/nd-factory/mission-freedom.md の「新しい形」）
 */
export function developmentRefused(row: Pick<SessionContainerRow, "consultation">, machine: Pick<MachineRow, "runtime_version" | "runtime_features">): HandlerOutput | null {
  if (row.consultation === undefined) return null;
  if (row.consultation.mission !== true) return NOT_FOUND;
  return supportsFeature(machine, "mission_development") ? null : refuse(409, "runtime_outdated");
}

// フロントが見せた実行。その後に動いていれば null。続きを流すのはセッションのリポジトリの中なので、ほかのリポジトリの名前が付いたものは外す
async function shownRun(ctx: HandlerContext, row: SessionContainerRow, { issue, updated_at }: ChangeItem): Promise<QueueRun | null> {
  const queue = await readQueue(ctx.db, row.machine_id, row.session_id, ctx.clock.epochMs());
  return queue?.queue.runs.find((run) => run.issue === issue && run.updated_at === updated_at && isSessionRun(run.repo, row.repository)) ?? null;
}

// 止まった実行の続きを流す指示を残す。始めるときと同じ照らしを通す
const continueRun: Change = async (row, ctx, machine, item) => {
  const refused = developmentRefused(row, machine);
  if (refused !== null) return refused;
  const last = row.continued_run;
  if (row.instruction === "run" && last?.issue === item.issue && last?.run_updated_at === item.updated_at) return accepted(row);
  if (isPausedContainer(row)) return refuse(409, "session_paused");
  if (row.state !== "running" || row.instruction !== null) return STATE_MISMATCH;
  const run = await shownRun(ctx, row, item);
  if (run === null || !NDF_UNFINISHED_RESULTS.has(run.result)) return STATE_MISMATCH;
  if (!supportsFeature(machine, "continue_run")) return refuse(409, "runtime_outdated");
  const can = await startable(ctx, machine, row.project_id, row.repository);
  if ("result" in can) return can;
  const now = ctx.clock.iso();
  const out = instruct(row, { state: "running", step: "run", instruction: "run", continued_run: { issue: run.issue, run_updated_at: run.updated_at, run_step: run.step, run_reason: run.reason, state: "starting", problem: null, at: now } }, now);
  return { ...out, writes: [...out.writes, ...can.checks] };
};

/** 止まっているセッションでは、フロントが中断と出す結果（apps/web の queue-view.ts）。実行中か、スロットの空きを待ったまま止まったもの */
const HALTED_RESULTS: ReadonlySet<string> = new Set(["running", "queued"]);

// 止まった実行を「承認待ち・問い合わせ」から外す。止まっているセッションの実行は、止まる間に進んだ最終更新がまだ届いていないので、外した時刻まで隠す
const dismissRun: Change = async (row, ctx, _machine, item) => {
  const run = await shownRun(ctx, row, item);
  const halted = row.state === "stopped" || row.state === "failed";
  if (run === null || !(NDF_UNFINISHED_RESULTS.has(run.result) || (halted && HALTED_RESULTS.has(run.result)))) return STATE_MISMATCH;
  const before = row.dismissed_runs ?? [];
  if (before.some((d) => d.issue === run.issue && d.until >= run.updated_at)) return accepted(row);
  const now = ctx.clock.iso();
  const until = halted && now > run.updated_at ? now : run.updated_at;
  return accepted(row, [patched(row, { dismissed_runs: [...before.filter((d) => d.issue !== run.issue), { issue: run.issue, until }].slice(-DISMISSED_RUNS_MAX) }, now)]);
};

// 実行の無いキューの項目（リリースの失敗など）を、対処済みにして「承認待ち・問い合わせ」から外す。フロントが見せた理由と今の理由が違えば、
// 新しい失敗を見ていないので断る。同じ項目の前の印は、新しい理由のものに置き換える。
// 同じリポジトリ・名前の項目は 2 つ並びうる（NDF は、失敗したリリースと、同じ種別を出すかの質問を同じ名前で返す）ので、理由まで同じものを指す
const dismissItem: Change = async (row, ctx, _machine, { repo, name, reason = null }) => {
  const queue = await readQueue(ctx.db, row.machine_id, row.session_id, ctx.clock.epochMs());
  const shown = queue?.queue.items.find((item) => item.repo === repo && item.name === name && item.reason === reason) ?? null;
  if (shown === null) return STATE_MISMATCH;
  const before = row.dismissed_items ?? [];
  if (before.some((d) => d.repo === shown.repo && d.name === shown.name && d.reason === reason)) return accepted(row);
  const rest = before.filter((d) => d.repo !== shown.repo || d.name !== shown.name);
  return accepted(row, [patched(row, { dismissed_items: [...rest, { repo: shown.repo, name: shown.name, reason }].slice(-DISMISSED_RUNS_MAX) }, ctx.clock.iso())]);
};

// 順番待ちの並び順を変える指示を残す（#1580。session-queues.md の「順番待ちの並び順」）。セッションのコンテナの指示（instruction）は使わず、
// 行の queue_order に最新の 1 つを持ち、ハートビートの応答で nd ランタイムへ渡す。停止・再開などの指示と並んでも、どちらも止めない。
// フロントが見せた順番待ちの項目と、最後に届いたキューのそのリポジトリの順番待ちの項目がそろわなければ、見せた後に変わったので断る
const orderQueue: Change = async (row, ctx, machine, { repo, names }) => {
  if (repo === undefined || names === undefined) return NOT_FOUND;
  const refused = developmentRefused(row, machine);
  if (refused !== null) return refused;
  if (row.state !== "running") return STATE_MISMATCH;
  if (stateOf(machine, ctx.clock.epochMs()) !== "online" || machine.paused === true) return refuse(409, "containers_unavailable");
  const queue = await readQueue(ctx.db, row.machine_id, row.session_id, ctx.clock.epochMs());
  const items = queue === null ? [] : orderableItems(queue.queue, repo);
  const github = items.find((item) => item.github !== undefined)?.github;
  if (queue?.queue.order !== true || github === undefined) return refuse(409, "order_unavailable");
  if (!sameMembers(items.map((item) => item.name), names)) return STATE_MISMATCH;
  const last = row.queue_order;
  const done = (orderId: string, writes: readonly TransactItem[] = []): HandlerOutput => ({ result: { ok: true, item: { session_id: row.session_id, order_id: orderId } }, writes });
  // 同じ指示の 2 回目
  if (last?.state === "pending" && last.repo === repo && sameOrder(last.names, names)) return done(last.order_id);
  const now = ctx.clock.iso();
  const order = { order_id: newIdempotencyKey(ctx.clock), repo, github, names: [...names], state: "pending" as const, problem: null, at: now };
  return done(order.order_id, [patched(row, { queue_order: order }, now)]);
};

// 名前（タイトル）を変える。マシンへの指示を残さず、世代も進めないので、止めたセッションとマシンがつながっていないセッションも変えられる。
// 名前は外せない（形が空の名前を断る）。削除の途中は断る。同じ名前の 2 回目は何も書かない
const rename: Change = (row, ctx, _machine, { name }) => {
  if (row.state === "deleting") return STATE_MISMATCH;
  if (name === undefined || row.name === name) return accepted(row);
  return accepted(row, [
    {
      table: "local",
      op: "update",
      key: sessionContainerKey(row),
      update: [{ kind: "set", path: "name", value: name }, { kind: "set", path: "updated_at", value: ctx.clock.iso() }, { kind: "increment", path: "version", by: 1 }],
      condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
      onConflict: "state_mismatch",
    },
  ]);
};

// 人が確かめた中身（confirmed）だけを渡す。マシンが数え直し、違っていれば消さずに知らせ直す。強制削除でも同じ確かめを通す
const remove: Change = (row, ctx, _machine, item) => {
  // 削除の支度の途中に強制に切り替えるときは、確かめを受けた数のまま強制にする（確かめを 2 回に分けない）
  const switching = row.state === "deleting" && item.force === true && row.force !== true && item.confirmed === undefined;
  const confirmed = switching ? row.confirmed : (item.confirmed ?? null);
  if (row.state === "deleting" && sameValue(row.confirmed, confirmed) && row.force === item.force) return accepted(row);
  return instruct(row, { state: "deleting", step: "delete", instruction: "delete", confirmed, ...forced(item.force) }, ctx.clock.iso());
};

// 停止と削除を確定したら、そのセッションのエディターと手元の Chrome への接続を切る（session-editor.md の「切るとき」）
const closingLinks = (deps: LocalDeps, out: HandlerOutput, row: SessionContainerRow, ctx: HandlerContext): HandlerOutput =>
  out.result.ok && out.writes.length > 0
    ? {
        ...out,
        afterCommit: async () => {
          await closeLinks({ access: deps.editors, db: ctx.db, nowMs: ctx.clock.epochMs(), log: deps.log }, row.machine_id, (opener) => opener.session_id === row.session_id, "session");
        },
      }
    : out;

// 別の PC へ移す準備の途中なら、停止は取りやめになる。元の PC の行は停止中に戻る
const stopOrCancelMove = (deps: LocalDeps): Change => async (row, ctx, _machine, item) => {
  const now = ctx.clock.iso();
  const cancelled = await cancelMove(ctx.db, row, now);
  return cancelled === null ? closingLinks(deps, stop(row, now, item.force), row, ctx) : accepted(row.moving_to === undefined ? { ...row, state: "moved" } : row, cancelled);
};

// 別の PC へ移す準備の途中は、先に取りやめるまで消さない。移した後の元の PC の行は、移した先が受け取り終えるまで消さない
const removeUnlessMoving = (deps: LocalDeps): Change => async (row, ctx, machine, item) =>
  row.moving_to !== undefined || (await openSourceOf(ctx.db, row)) !== null || (await isAwaited(ctx.db, row)) ? STATE_MISMATCH : await discardingCarry(deps, ctx.db, closingLinks(deps, await remove(row, ctx, machine, item), row, ctx), carryMachinesOf(row), row.session_id);

// 移す先を選んだ再開だけを、フィーチャートグル session_move で隠す
const resumeHandler = (deps: LocalDeps): Handler => {
  const handler = changeHandler(resume(deps));
  const moving = whenFlagOn(deps.flags ?? { isOn: async () => false }, "session_move", handler);
  return (raw, ctx) => ((raw as ChangeItem).to_machine_id === undefined ? handler : moving)(raw, ctx);
};

export const sessionContainersHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_containers.list": listHandler(deps),
  "session_queues.list": queuesListHandler(deps),
  "session_containers.create": createHandler(deps),
  "session_containers.stop": changeHandler(stopOrCancelMove(deps)),
  "session_containers.resume": resumeHandler(deps),
  "session_containers.restart": changeHandler(async (row, ctx, machine, item) => closingLinks(deps, await restart(deps)(row, ctx, machine, item), row, ctx)),
  "session_containers.pause": whenPauseOn(deps, "pause"),
  "session_containers.unpause": whenPauseOn(deps, "unpause"),
  "session_containers.rename": changeHandler(rename),
  "session_secrets.give": changeHandler(give(deps)),
  "session_containers.delete": changeHandler(removeUnlessMoving(deps)),
  "session_runs.continue": changeHandler(continueRun),
  "session_runs.dismiss": changeHandler(dismissRun),
  "session_queue_items.dismiss": changeHandler(dismissItem),
  "session_queue_order.update": changeHandler(orderQueue),
  "consultations.create": consultHandler(deps),
  "consultations.push": changeHandler(push),
  "consultations.hand": changeHandler(hand(deps)),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

// ほかの書き込みと並んで外れたら false（次のハートビートか、送り直しで続ける）
const write = async (db: Db, item: TransactItem): Promise<boolean> => (await writeAtomically(db, [item])).ok;

// 持ち主の席が無くなったチームの、動いているか準備しているセッションの ID。渡したシークレットを使い続けさせないために止める（secrets.md の「消す・移す・外れる」）
const seatlessSessions = (db: Db, userId: Id<"usr">, rows: readonly SessionContainerRow[]): Promise<ReadonlySet<string>> => seatlessOf(db, userId, rows.filter(isActive));

// 状態によらず、持ち主の席が無いチームのセッション
async function seatlessOf(db: Db, userId: Id<"usr">, rows: readonly SessionContainerRow[]): Promise<ReadonlySet<string>> {
  const teams = [...new Set(rows.map((row) => row.team_id as Id<"team">))];
  const seats = await Promise.all(teams.map((id) => seatOf(db, id, userId)));
  return new Set(rows.filter((row) => seats[teams.indexOf(row.team_id as Id<"team">)] === null).map((row) => row.session_id));
}

// 持ち主が席を失ったチームのセッションを止め、マシンに実際にあるコンテナへ、指示の終わっている行を合わせる。
// 短いセッション ID の無い行（付ける前に作ったもの）には番号を付ける。並んだ採番に外れたら、次の回に付ける。
// 名前の無い行（始めたときの名前を付ける前に作ったもの）には、前の版の会話のタイトルか始めたときの名前を一度だけ付ける。
// sessions が無ければ（Docker に聞けなかった回）状態を合わせない。返す値は、マシンがまだ終えていない指示があるか
export async function containersHeartbeat(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, sessions: HeartbeatContainers["sessions"], nowMs: number, editors?: EditorAccess, carries?: CarryAccess): Promise<boolean> {
  const unnumbered = await readContainers(db, machineId);
  const backfill = unnumbered.some((row) => row.short_id === undefined) ? backfillWrites(userId, await readSessionNumber(db, userId), unnumbered) : [];
  if (backfill.length > 0) await writeAtomically(db, backfill);
  const unnamed = (backfill.length === 0 ? unnumbered : await readContainers(db, machineId)).filter((row) => row.name === undefined);
  if (unnamed.length > 0) {
    const [conversations, timeZone] = await Promise.all([readSessions(db, machineId), timeZoneOfUser(db, userId)]);
    for (const row of unnamed) await write(db, nameWrite(row, await legacyName(db, row, conversations, timeZone)));
  }
  const rows = backfill.length === 0 && unnamed.length === 0 ? unnumbered : await readContainers(db, machineId);
  const now = new Date(nowMs).toISOString();
  const seatless = await seatlessSessions(db, userId, rows);
  for (const row of rows.filter((r) => seatless.has(r.session_id))) for (const item of stopWrites(row, now)) await write(db, item);
  // 席を失ったチームのエディターと手元の Chrome への接続も切る
  if (seatless.size > 0) await closeLinks({ access: editors, db, nowMs }, machineId, (opener) => seatless.has(opener.session_id), "team");
  let conversations: readonly ListedSessionRow[] | undefined;
  let stopsMoved = false;
  for (const row of sessions === undefined ? [] : rows) {
    if (seatless.has(row.session_id) || row.instruction !== null) continue;
    const reported = sessions?.find((s) => s.session_id === row.session_id);
    const actual = reported?.state;
    // 別の PC へ移したセッションが、切れていた PC で動いていた。区切りを待たずに止める
    if (row.state === "moved") {
      if (actual === "running") stopsMoved = (await writeAtomically(db, instruct(row, { state: "moved", step: "stop", instruction: "stop", force: true }, now).writes)).ok || stopsMoved;
      continue;
    }
    if (row.state === "failed" && actual === "running") conversations ??= await readSessions(db, machineId);
    const patch = { ...actualPatch(row, actual, conversations ?? [], nowMs), ...standbyPatch(row, reported?.standby_at) };
    if (Object.keys(patch).length === 0) continue;
    // 移す準備の間に元の PC で動いたら、まとめた中身と変わるので取りやめる。コピーも、続きに使えないので消す
    const ran = patch.state === "running" || patch.state === "paused";
    const discarded = ran ? await discardCarry(carries, db, [row.machine_id], row.session_id) : null;
    const { ok } = await writeAtomically(db, [patched(row, patch, now, ran ? (["fell_at", "moving_to"] as const).filter((key) => row[key] !== undefined) : []), ...(ran ? await retireTargetOf(db, row, now) : []), ...(discarded?.writes ?? [])]);
    if (ok) await discarded?.remove();
  }
  return stopsMoved || seatless.size > 0 || rows.some((row) => row.instruction !== null);
}

/**
 * nd ランタイムが頼んだ、満杯で Docker が止まる前に動いていたセッションの再開（#1762。storage-reserve.md の「止まる前のセッションの再開」）。containersHeartbeat で行を合わせた後に呼ぶ。
 * 人が再開を押したときと同じ照らしを、今渡している組のまま通す。断ったら停止中のまま理由を残す。人が止めたか、ほかの指示の出たセッションは再開しない。
 * settled は済んだもので、載せないもの（コンテナを使えない・PC を休ませている・書き込みが外れた）は nd ランタイムが頼み直す。started は始める指示を出したか
 */
export async function sessionsResume(deps: LocalDeps, ctx: CheckContext, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, sessionIds: readonly string[]): Promise<{ readonly settled: string[]; readonly started: boolean }> {
  const settled: string[] = [];
  let started = false;
  const machine = sessionIds.length === 0 ? null : await readMachine(ctx.db, userId, machineId);
  if (machine === null) return { settled, started };
  for (const sessionId of sessionIds) {
    const row = await readContainer(ctx.db, machineId, sessionId);
    // 止まったことをまだ行に合わせていない（指示の途中か、書き込みが外れた）。合わせた後の回で再開する
    if (row?.state === "running") continue;
    if (row?.state !== "stopped" || row.fell_at === undefined) {
      settled.push(sessionId);
      continue;
    }
    const { result, writes, afterCommit } = await startAgain(deps, row, ctx, machine, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
    // 休ませる指示と並んだら、断った理由を残さない。止めたセッションとして印に入り、戻すときに再開する
    if (!result.ok && (result.reason === "containers_unavailable" || result.reason === "machine_stopped")) continue;
    const items = result.ok ? writes : [patched(row, { problem: { code: "resume_refused", text: String(result.reason) } }, ctx.clock.iso(), ["fell_at"])];
    if (!(await writeAtomically(ctx.db, items)).ok) continue;
    if (result.ok) await afterCommit?.();
    settled.push(sessionId);
    started ||= result.ok;
  }
  return { settled, started };
}

/**
 * 休ませた PC を戻したとき（ハートビートの止めた印の写しが starting）、印の止めたセッションだけを再開する（pc-stop.md の「戻す」）。
 * 起こすのは、止まっていて指示の無い行だけで、休ませる前から止まっていたもの（印に無い）・休ませる間に人が削除したか再開したものは起こさない。
 * 照らしと書く差分は再起動の止めた後と同じで、断られたら停止中のまま理由（resume_refused）を残す。壊れたリポジトリのあるもの（broken）は起こさず、
 * 停止中のまま理由（repository_broken）を残す。指示を書いたら真
 */
export async function restedResumes(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids">, mark: Pick<MachineStopMark, "sessions" | "broken">, nowMs: number, carries?: CarryAccess): Promise<boolean> {
  const now = new Date(nowMs).toISOString();
  const waiting = async (sessionId: string): Promise<SessionContainerRow | null> => {
    const row = await readContainer(db, machine.machine_id, sessionId);
    return row?.state === "stopped" && row.instruction === null && row.restart_at === undefined && row.moving_to === undefined ? row : null;
  };
  for (const { session_id, repositories } of mark.broken ?? []) {
    const row = await waiting(session_id);
    if (row !== null) await write(db, patched(row, { problem: { code: "repository_broken", text: repositories.join("\n").slice(0, SESSION_PROBLEM_TEXT_MAX) } }, now));
  }
  let instructed = false;
  for (const sessionId of mark.sessions) {
    const row = await waiting(sessionId);
    if (row === null) continue;
    const allowed = await allowedRepository(db, machine, row.project_id, row.repository);
    const patch = afterRestartStop(row, { state: "stopped" }, allowed, now) as Patch;
    const starts = patch.instruction === "start";
    const discarded = starts ? await discardCarry(carries, db, [row.machine_id], row.session_id) : null;
    const { ok } = await writeAtomically(db, [patched(row, patch, now), ...(discarded?.writes ?? [])]);
    if (ok) await discarded?.remove();
    instructed ||= starts;
  }
  return instructed;
}

type ActualState = NonNullable<HeartbeatContainers["sessions"]>[number]["state"];

/**
 * 指示の終わっている行を、マシンにある実際のコンテナに合わせる値。合わせなくてよければ null（session-containers.md の「指示と知らせ」）。
 * 失敗の行は、コンテナが動いていて今の会話も動いているときだけ動いている扱いに戻し、失敗の理由は知らせとして残す（#1602）。
 * 止まっているか消えたか、会話が起きていなければ、失敗のままにする。一時停止で凍っていれば、一時停止中に戻す（止める前に凍った所から戻せなかった）。
 * 一時停止中に止まった行には、止まった時刻（fell_at）を付けない。人が動かさないと選んでいたので、自動では再開しない
 */
function actualPatch(row: SessionContainerRow, actual: ActualState | undefined, conversations: readonly ListedSessionRow[], nowMs: number): Patch | null {
  const now = new Date(nowMs).toISOString();
  if (row.state === "failed" && actual === "paused") return { state: "paused", paused_at: now };
  if (row.state === "failed") return actual === "running" && isConversationLive(row, conversations, nowMs) ? { state: "running" } : null;
  if ((row.state !== "running" && row.state !== "stopped" && row.state !== "paused") || actual === row.state) return null;
  if (actual === undefined) return { state: "failed", step: "container", problem: { code: "container_missing", text: "" } };
  if (actual === "paused") return { state: actual, paused_at: now };
  if (row.state === "paused") return { state: actual, ...(actual === "running" ? { unpaused_at: now } : {}) };
  return { state: actual, ...(actual === "stopped" ? { fell_at: now } : {}) };
}

/** 待機モードの知らせ（#1568）を行に合わせる値。知らせていない（前の版か、まだ確かめていない）か、同じなら何もしない */
const standbyPatch = (row: SessionContainerRow, reported: string | null | undefined): Patch | null => (reported === undefined || (row.standby_at ?? null) === reported ? null : { standby_at: reported });

// 今の会話が、最後に始めるか再開した後に始まり、終わっていないか。止める前の会話は数えない
function isConversationLive(row: SessionContainerRow, conversations: readonly ListedSessionRow[], nowMs: number): boolean {
  const conversation = conversationOf({ ...row, state: "running" }, conversations, nowMs);
  return conversation !== null && conversation.state?.kind !== "ended" && conversation.started_at >= (row.resumed_at ?? row.created_at);
}

/** コンテナの `nd-doc` に渡す、プロジェクトの共有文書の置き場 */
export const documentPlaceOf = (webOrigin: string, team_id: string, project: ProjectRow): SharedDocumentPlace => ({ web_origin: webOrigin, team_id, project_id: project.project_id, github_repo: project.shared_documents?.github_repo ?? null });

// 始めるか動いているセッションごとの、共有文書の置き場（shared-documents.md の「置き場をコンテナへ伝える」）。テーマの相談と、前の版の nd ランタイムのミッションのセッションと、
// 持ち主の席が無いチームと、セッションの後でほかのチームへ移ったプロジェクトの分は返さない
export async function sessionDocumentPlaces(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, webOrigin: string): Promise<SessionDocumentPlace[]> {
  const machine = await readMachine(db, userId, machineId);
  if (machine === null) return [];
  const rows = (await readContainers(db, machineId)).filter((row) => isActive(row) && developmentRefused(row, machine) === null);
  return (await withSeatedProject(db, userId, rows)).map(({ row, project }) => ({ session_id: row.session_id, place: documentPlaceOf(webOrigin, row.team_id, project) }));
}

// 始めるか動いているセッションのうち、持ち主の席があり、プロジェクトがセッションを始めたときのチームのままのもの
async function withSeatedProject(db: Db, userId: Id<"usr">, rows: readonly SessionContainerRow[]): Promise<{ readonly row: SessionContainerRow; readonly project: ProjectRow }[]> {
  const seatless = await seatlessSessions(db, userId, rows);
  const projects = new Map(await Promise.all([...new Set(rows.map((row) => row.project_id))].map(async (id) => [id, (await loadProject(db, id))?.row] as const)));
  return rows.flatMap((row) => {
    const project = projects.get(row.project_id);
    return seatless.has(row.session_id) || project === undefined || project.current_team_id !== row.team_id ? [] : [{ row, project }];
  });
}

/** 選択を、そのプロジェクトで使うか（plugins.md の「委任の範囲」）。だれがどの経路で足したかは見ない */
const isInScope = (scope: PluginScope, projectId: string): boolean => (scope.kind === "all" ? !scope.excluded_project_ids.includes(projectId) : scope.project_ids.includes(projectId));

// 始めるか動いているセッションごとの、使うプラグインと Skill（plugins.md の「1 つを置くまで」）。無効のもの・渡さない名前のもの・プロジェクトが使う範囲に入らないものは載せず、
// 使うものの無いセッションと、持ち主の席が無いチームと、セッションの後でほかのチームへ移ったプロジェクトの分は返さない
export async function sessionPlugins(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }): Promise<SessionPluginsOf[]> {
  const chosen = (await loadAll(db, pluginCodec, `USER#${userId}`, PLUGIN_PREFIX, "users"))
    .map(({ row }) => row)
    .filter(({ enabled, name }) => enabled && !RESERVED_PLUGIN_NAMES.includes(name));
  if (chosen.length === 0) return [];
  const rows = (await readContainers(db, machineId)).filter(isActive);
  return (await withSeatedProject(db, userId, rows)).flatMap(({ row: { session_id, project_id } }) => {
    const plugins = chosen
      .filter(({ scope }) => isInScope(scope, project_id))
      .slice(0, PLUGINS_MAX)
      .map(({ name, repository, path, commit_sha }) => ({ name, repository, path, commit_sha }));
    return plugins.length === 0 ? [] : [{ session_id, plugins }];
  });
}

// 始めるか動いているセッションごとの、プロジェクトの設定の写し（session-claude.md の「プロジェクトの設定の写し」）。秘密の値は読まない。
// シークレットとクラウドは、そのセッションに渡すものだけを載せる。持ち主の席が無いチームと、セッションの後でほかのチームへ移ったプロジェクトの分は返さない
export async function sessionProjects(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }): Promise<SessionProjectOf[]> {
  const rows = (await readContainers(db, machineId)).filter(isActive);
  const seatless = await seatlessSessions(db, userId, rows);
  const projectIds = [...new Set(rows.map((row) => row.project_id))];
  const projects = new Map(await Promise.all(projectIds.map(async (id) => [id, { project: (await loadProject(db, id))?.row, repositories: (await repositoriesOf(db, id)).map(({ row }) => row) }] as const)));
  const listed = rows.flatMap((row) => {
    const { project, repositories = [] } = projects.get(row.project_id) ?? {};
    return seatless.has(row.session_id) || project === undefined || project.current_team_id !== row.team_id || repositories.length === 0 ? [] : [{ row, name: project.name, repositories }];
  });
  const machine = listed.length === 0 ? null : await readMachine(db, userId, machineId);
  return await Promise.all(
    listed.map(async ({ row, name, repositories }) => {
      const secrets = machine === null ? [] : (await givenSecrets(db, machine, row)).slice(0, SESSION_PROJECT_SECRETS_MAX);
      return {
        session_id: row.session_id,
        project: {
          name,
          // 真なら、nd ランタイムは計画・引継ぎの写し・サブリポジトリの取得をしない
          consultation: machine === null ? row.consultation !== undefined : developmentRefused(row, machine) !== null,
          repositories: [...repositories]
            .sort((a, b) => Number(b.primary) - Number(a.primary) || a.added_at.localeCompare(b.added_at))
            .slice(0, SESSION_PROJECT_REPOSITORIES_MAX)
            .map(({ github_repo, primary }) => ({ github_repo, primary })),
          secrets: secrets.map(({ row: secret }) => {
            const label = toolLabelOf(secret);
            return { name: secret.name, kind: secret.kind, description: secret.description ?? null, ...(label === null ? {} : { label }) };
          }),
          clouds: row.clouds ?? [],
        },
      };
    }),
  );
}

// 今の組をまだ置いていない動いているセッション（secrets.md の「届ける道」）。ミッションのセッションでは、アカウントのシークレットの登録・変更・削除があれば版を上げる。渡した値が変わったか消えていれば、先に消えたものを組から外して版を上げる（「値の変更と削除」）。
// 席か割り当ての変わったセッションは返さず、版も上げない（受け取りの要求も断る）。並んだ書き込みに外れたら、次のハートビートで見直す
export async function sessionSecretsWanted(db: Db, { row: machine }: { readonly row: MachineRow }, nowMs: number): Promise<{ session_id: string; generation: number; revision: number }[]> {
  const now = new Date(nowMs).toISOString();
  const rows = (await readContainers(db, machine.machine_id as Id<"mch">)).filter((row) => takesLiveSecrets(row) && (row.consultation === undefined ? wantsSecrets(row) || (row.secret_ids?.length ?? 0) > 0 : takesAccountSecrets(row, machine)));
  const seen = rows.some((row) => row.consultation !== undefined) ? accountDigest(await accountSecretRows(db, machine.user_id)) : undefined;
  const changeOf = async (row: SessionContainerRow): Promise<Pick<Patch, "secret_ids" | "account_secrets_seen"> | null> => {
    if (row.consultation !== undefined) return seen === undefined || row.account_secrets_seen === seen ? null : { account_secrets_seen: seen };
    const left = await secretsAfterChange(db, machine.user_id, row);
    return left === null ? null : { secret_ids: left };
  };
  const wanted = await Promise.all(
    rows.map(async (row) => {
      if (!(await stillSeated(db, machine, row)).ok) return [];
      const change = await changeOf(row);
      if (change !== null && !(await writeAtomically(db, [revisedSecrets(row, change, now)])).ok) return [];
      if (change === null && !wantsSecrets(row)) return [];
      return [{ session_id: row.session_id, generation: row.generation, revision: (row.secrets_revision ?? 0) + (change === null ? 0 : 1) }];
    }),
  );
  return wanted.flat();
}

// 一覧の組。相談のセッションは持ち主だけのリポジトリなので、チームのセッションとは混ぜない
const numberGroupOf = (row: SessionContainerRow): string => (row.consultation === undefined ? `team:${row.team_id}` : "consultation");

/** ミッションのセッションの行か。状態は見ない */
export const isMissionRow = (row: SessionContainerRow): boolean => row.consultation?.mission === true;

// 始めるか動いているセッションごとの、自分の短いセッション ID と、同じ組の持ち主のセッション（ほかのマシンの分も含む）の一覧（session-claude.md の「短いセッション ID」）。
// 持ち主の席が無いチームのセッションと、番号の無いセッションは返さず、一覧にも載せない。
// 指示を送る先を選べるように、ミッションのセッションには持ち主の席のあるチームのセッションの全部を、ほかのセッションには組によらずミッションのセッションを載せる（session-messages.md）
export async function sessionNumberLists(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }): Promise<SessionNumbersOf[]> {
  const machines = (await readOwnerMachines(db, userId)).filter((m) => m.state !== "deleted");
  const all = (await Promise.all(machines.map((m) => readContainers(db, m.machine_id))))
    .flat()
    .flatMap((row) => (row.short_id === undefined || row.state === "deleting" || row.state === "moved" || row.moving_to !== undefined ? [] : [{ row, shortId: row.short_id }]))
    .sort((a, b) => b.shortId - a.shortId);
  const own = all.filter(({ row }) => row.machine_id === machineId && isActive(row));
  const readsPause = machines.some((machine) => machine.machine_id === machineId && supportsFeature(machine, "pause"));
  const seatless = await seatlessOf(db, userId, (own.some(({ row }) => isMissionRow(row)) ? all : all.filter((one) => own.includes(one) || isMissionRow(one.row))).map(({ row }) => row));
  return own.flatMap(({ row, shortId }) => {
    if (seatless.has(row.session_id)) return [];
    const sessions = all
      .filter((other) => other.row.session_id !== row.session_id && !seatless.has(other.row.session_id) && (isMissionRow(row) || isMissionRow(other.row) || numberGroupOf(other.row) === numberGroupOf(row)))
      .slice(0, SESSION_NUMBER_ENTRIES_MAX)
      .map(({ row: { name, repository, branch, state }, shortId: id }) => ({ short_id: id, name: name ?? null, repository, branch, state: stateForRuntime(state, readsPause) }));
    return [{ session_id: row.session_id, numbers: { short_id: shortId, sessions } }];
  });
}

/**
 * キューの項目に、今の結果と理由で初めて届いた時刻（since）を付ける。NDF は項目の時刻を返さないので、前に届いたキューに同じ項目
 * （リポジトリ・名前・結果・理由が同じ）があればその時刻を引き継ぎ、無ければ届いた時刻にする。フロントは、古い失敗かを見分けるのに使う。
 * 計画に載っていない止まった実行にも、同じ止まり（最終更新まで同じ）の時刻を引き継いで付ける。失敗を捌く期限を、ここから数える（#1507）
 */
function stampSince(queue: SessionQueue, before: SessionQueue | null, receivedAt: string): SessionQueue {
  const items = queue.items.map(({ since: _sent, ...item }) => {
    const same = before?.items.find((b) => b.repo === item.repo && b.name === item.name && b.result === item.result && b.reason === item.reason);
    return { ...item, since: same?.since ?? receivedAt };
  });
  const stray = new Set(strayStops(queue));
  const strayBefore = before === null ? [] : strayStops(before);
  const runs = queue.runs.map((run) => {
    const { since: _sent, ...rest } = run;
    if (!stray.has(run)) return rest;
    const same = strayBefore.find((b) => b.repo === run.repo && b.issue === run.issue && b.result === run.result && b.updated_at === run.updated_at);
    return { ...rest, since: same?.since ?? receivedAt };
  });
  return { ...queue, items, runs };
}

/**
 * 題の無い項目と実行に、前に届いたキューの同じ Issue の題を引き継ぐ。nd ランタイムが題を読めない間も、番号だけの行にしない（#2277）。
 * 管理先の種類が違う値の題は、番号が同じでも別の Issue のものなので引き継がない（#2357）
 */
function keepTitles(queue: SessionQueue, before: SessionQueue | null): SessionQueue {
  if (before === null) return queue;
  const keyOf = ({ repo, tracker }: Pick<SessionQueue["items"][number], "repo" | "tracker">, name: string): string => `${tracker?.kind ?? "github"}:${repo}/${name}`;
  const known = new Map([...before.runs.map((run) => [keyOf(run, `#${run.issue}`), run.title ?? null] as const), ...before.items.map((item) => [keyOf(item, item.name), item.title] as const)].filter(([, title]) => title !== null));
  const runs = queue.runs.map((run) => {
    const title = run.title ?? known.get(keyOf(run, `#${run.issue}`));
    return title == null ? run : { ...run, title };
  });
  return { ...queue, items: queue.items.map((item) => ({ ...item, title: item.title ?? known.get(keyOf(item, item.name)) ?? null })), runs };
}

/**
 * セッションを始めるときに添えた最初の文を、始めた会話へ送る（api.md の「最初の文」）。会話の行を書いた後に、ハートビートのたびに呼ぶ。
 * 入力の行を作る書き込みと、文を行から消す書き込みを 1 つのトランザクションにし、読んだ版を条件にするので、2 回は送らない。
 * 会話がまだ無いか終わっていれば、文を残して次の回に見る。本人が確定した文には出所の印を付けず、ミッションの証明で始めたセッションの文には送り元のセッションの印を付ける。命令の印は付けず、/ で始まる文もふつうの文として送る
 */
export async function firstMessagesHeartbeat(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, { clock, audit }: { readonly clock: Clock; readonly audit: AskAudit }): Promise<void> {
  const waiting = (await readContainers(db, machineId)).filter((row) => row.state === "running" && row.first_message !== undefined);
  if (waiting.length === 0) return;
  const [sessions, owner] = await Promise.all([readSessions(db, machineId), ownerNameColumn(db, userId)]);
  for (const row of waiting) {
    const conversation = conversationOf(row, sessions, clock.epochMs());
    if (conversation === null || conversation.state?.kind === "ended" || row.first_message === undefined) continue;
    const sent = messageWrites({ machineId, conversation, text: row.first_message, columns: row.first_message_from === undefined ? owner : { origin: "session_message", from_session: row.first_message_from }, clock, audit });
    // 書けなければ、次のハートビートで送る
    await writeAtomically(db, [...sent, patched(row, {}, clock.iso(), ["first_message", "first_message_from"])]);
  }
}

/** キューの失敗を会話へ自動で頼むのに要るもの（#1084）。clock は会話への文の ID と時刻、audit は頼んだことを残す操作の記録の行 */
export type QueueAsk = { readonly clock: Clock; readonly audit: AskAudit };

// 送られたセッションのキューで、行を丸ごと上書きする。このマシンに行の無いセッション（削除したものと、知らないもの）のキューは捨てる。
// ask があれば、キューの失敗の段を決めて、今頼む段のものをそのセッションの会話へ頼む（queue-asks.ts）。頼めなくてもキューは書く。
// キューは変わったときだけ届くので、送られなかった動いているセッションも、段の期限（failure_due）を過ぎていれば、そのときだけキューを読んで次の段へ頼む（#1656）
export async function queuesHeartbeat(db: Db, machineId: Id<"mch">, queues: readonly HeartbeatQueue[], nowMs: number, ask?: QueueAsk): Promise<void> {
  if (queues.length === 0 && ask === undefined) return;
  const containers = await readContainers(db, machineId);
  const received_at = new Date(nowMs).toISOString();
  const triaged: { readonly container: SessionContainerRow; readonly queue: SessionQueue | null }[] = [];
  for (const { session_id, queue: sent } of queues) {
    const container = containers.find((row) => row.session_id === session_id);
    if (container === undefined) continue;
    // 項目も、止まった実行も、題の無い実行も無ければ、前のキューを読まない
    const before = sent.items.length === 0 && strayStops(sent).length === 0 && sent.runs.every((run) => run.title != null) ? null : await readQueue(db, machineId, session_id, nowMs);
    const queue = keepTitles(stampSince(sent, before?.queue ?? null, received_at), before?.queue ?? null);
    const item = rowToCreate(sessionQueueCodec, { version: 1, machine_id: machineId, session_id, queue, received_at, expire_at: Math.floor(nowMs / 1000) + QUEUE_RETENTION_SECONDS });
    await write(db, { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY });
    triaged.push({ container, queue });
  }
  if (ask === undefined) return;
  const sent = new Set(queues.map((queue) => queue.session_id));
  for (const container of containers) {
    if (sent.has(container.session_id) || container.state !== "running" || container.failure_due == null || Date.parse(container.failure_due) > nowMs) continue;
    triaged.push({ container, queue: (await readQueue(db, machineId, container.session_id, nowMs))?.queue ?? null });
  }
  // 会話と会話への文の行は、失敗があるときに 1 回だけ読む
  let read: { sessions: readonly ListedSessionRow[]; inputs: readonly LocalInputRow[] } | null = null;
  for (const { container, queue } of triaged) {
    const failing = queue !== null && queueFailures(queue, nowMs).length > 0;
    if (failing) read ??= { sessions: await readSessions(db, machineId), inputs: await readInputs(db, machineId, nowMs) };
    const asks = failing && read !== null ? autoAskWrites({ machineId, container, queue, ...read, ...ask }) : { writes: [], marks: [], due: null };
    const writes = [...asks.writes, ...triageMarks(container, asks, received_at)];
    // 書けなければ、次のハートビートで同じ失敗をまた頼む
    if (writes.length > 0) await writeAtomically(db, writes);
  }
}

// 段を尽くした失敗の印と、次に段の期限を見る時刻を、セッションのコンテナの行に書く。変わらなければ書かない
function triageMarks(container: SessionContainerRow, { marks, due }: Pick<AutoAsks, "marks" | "due">, now: string): TransactItem[] {
  const escalated = marks.length === 0 ? null : [...(container.escalated_failures ?? []).filter((e) => !marks.some((m) => m.repo === e.repo && m.name === e.name)), ...marks].slice(-DISMISSED_RUNS_MAX);
  const patch: Patch = { ...(escalated === null ? {} : { escalated_failures: escalated }), ...(due === (container.failure_due ?? null) ? {} : { failure_due: due }) };
  return Object.keys(patch).length === 0 ? [] : [patched(container, patch, now)];
}

// まだ結果を受けていない順番待ちの並び順の指示。動いているセッションの分だけを、セッションの ID の順に返す（#1580）
export async function queueOrdersWanted(db: Db, machineId: string): Promise<QueueOrderWanted[]> {
  const rows = await readContainers(db, machineId);
  return rows.flatMap(({ session_id, state, queue_order: order }) => (state !== "running" || order?.state !== "pending" ? [] : [{ session_id: session_id as Id<"ses">, order_id: order.order_id, repo: order.repo, github: order.github, names: order.names }]));
}

/** nd ランタイムが打った指示を NDF が受けなかった理由。行ごとに伏せてから切る。受けたなら null */
export const problemText = ({ state, text }: Pick<QueueOrderResult, "state" | "text">): string | null =>
  state === "failed" ? [...(text ?? "").split("\n").map((line) => redact(line) as string).join("\n")].slice(0, QUEUE_REASON_MAX).join("") : null;

// nd ランタイムが打った並び順の指示の結果を書く。今の指示と違う ID（後から別の順を指示した）の結果は捨てる。理由の文は行ごとに伏せてから書く
export async function queueOrderResults(db: Db, machineId: string, results: readonly QueueOrderResult[], nowMs: number): Promise<void> {
  if (results.length === 0) return;
  const rows = await readContainers(db, machineId);
  const now = new Date(nowMs).toISOString();
  for (const result of results) {
    const row = rows.find((r) => r.session_id === result.session_id);
    const order = row?.queue_order;
    if (row === undefined || order?.order_id !== result.order_id || order.state !== "pending") continue;
    // 書けなければ、nd ランタイムが次のハートビートで同じ結果を送り直す
    await write(db, patched(row, { queue_order: { ...order, state: result.state, problem: problemText(result), at: now } }, now));
  }
}

const startsWithSecrets = (row: SessionContainerRow, machine: Pick<MachineRow, "runtime_version" | "runtime_features">): boolean => row.instruction === "start" && ((row.secret_ids?.length ?? 0) > 0 || takesAccountSecrets(row, machine));
const startsWithClouds = (row: SessionContainerRow): boolean => row.instruction === "start" && (row.clouds?.length ?? 0) > 0;
const startsWithHandoff = (row: SessionContainerRow): boolean => row.instruction === "start" && row.state === "preparing" && row.continue_from !== undefined;

// まだ終えていない指示を、作った順（セッションの ID の順）に返す。withTeams なら、使用するチームを添えて nd ランタイムに判定させ、
// 判定できない前の版には、使用するチームの外（席を失ったか、オフにした）の start を渡さない。
// シークレットを受け取れない前の版には、渡すシークレットのある start を渡さず、失敗にする（値の無いまま始めさせない）。
// withConsultations でない前の版には、相談の start と push を渡さない。withRuns でない前の版には、run を渡さない。
// withClis なら、渡すシークレットと、証明を渡すクラウドが要る CLI を start に添える。
// withCloudTokens なら、クラウドの 1 時間の証明を渡すと決めた start に印を付ける。受け取れない前の版には付けず、連携を渡さない
// withHandoffs なら、「前のセッションから続ける」で始めた最初の start に印を付ける。再開では付けない（置いた文書は、新しい会話が書き直していることがある）
// withLanguages なら、start に持ち主の対話の言語を載せる（session-claude.md の「対話の言語」）
// withHandovers なら、まだ渡していない hand を、渡す文を添えて 1 回だけ返す。返す前に行の texts を消し、二度と返さない。消せなければ返さない（次の要求で返す）。
// 渡した後の hand と、withHandovers でない前の版への hand は返さない
// withMaterials なら、相談の start に、選んだ材料のうち持ち主に今見えるものを載せる（work-repository.md の「材料を足す」）。consultation には選んだ ID を載せない
// 別の PC から移す準備の start には、コピーを戻す印 carry を付ける。withMoves でない版には渡さない（起こしてよいかを確かめずに起こす）
// withExtension なら、start に、会話の量の上限の延長に答えられる印を付ける（context-extension.md の「nd ランタイムと API」）
// withForces なら、強制の stop と delete に印を付ける。受けられない前の版には付けず、区切ってから止めさせる
// withPauses なら、一時停止とそこからの再開（pause・unpause）を返す。扱えない版と、フィーチャートグル session_pause が Off の間は返さない
type Supports = { readonly withPauses?: boolean; readonly withExtension?: boolean; readonly withForces?: boolean; readonly withMoves?: boolean; readonly withMaterials?: boolean; readonly withTeams: boolean; readonly withSecrets: boolean; readonly withConsultations: boolean; readonly withRuns: boolean; readonly withClis: boolean; readonly withCloudTokens?: boolean; readonly withHandoffs?: boolean; readonly withLanguages?: boolean; readonly withHandovers?: boolean; readonly nowMs: number };
export async function sessionInstructions(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids" | "runtime_version" | "runtime_features">, { withPauses = false, withExtension = false, withForces = false, withMoves = false, withMaterials = false, withTeams, withSecrets, withConsultations, withRuns, withClis, withCloudTokens = false, withHandoffs = false, withLanguages = false, withHandovers = false, nowMs }: Supports): Promise<{ instructions: SessionInstruction[]; enabled_team_ids?: Id<"team">[] }> {
  const all = await readContainers(db, machine.machine_id);
  const unable = withSecrets ? [] : all.filter((row) => startsWithSecrets(row, machine));
  for (const row of unable) await write(db, patched(row, { state: "failed", step: "secrets", problem: { code: "runtime_outdated", text: "" }, instruction: null }, new Date(nowMs).toISOString()));
  const hands = new Map<string, NonNullable<ReturnType<typeof handoverToDeliver>>["instruction"]>();
  for (const row of withConsultations && withHandovers ? all : []) {
    const deliver = handoverToDeliver(row);
    if (deliver !== null && (await write(db, patched(row, { handover: deliver.after }, new Date(nowMs).toISOString())))) hands.set(row.session_id, deliver.instruction);
  }
  const moving = (await Promise.all(all.map(async (row) => (row.instruction === "start" && (await openSourceOf(db, row)) !== null ? [row] : [])))).flat();
  const handed = all.filter((row) => !unable.includes(row) && (withMoves || !moving.includes(row)) && (withRuns || row.instruction !== "run") && (withPauses || (row.instruction !== "pause" && row.instruction !== "unpause")) && (row.instruction !== "hand" || hands.has(row.session_id)) && (withConsultations || row.consultation === undefined || row.instruction === "stop" || row.instruction === "delete"));
  const clis = new Map(
    await Promise.all(
      handed
        .filter((row) => withClis && (startsWithSecrets(row, machine) || (withCloudTokens && startsWithClouds(row))))
        .map(async (row) => [row.session_id, clisFor(await givenSecrets(db, machine, row), withCloudTokens ? (row.clouds ?? []) : [])] as const),
    ),
  );
  const language = withLanguages && handed.some((row) => row.instruction === "start") ? await conversationLanguageOfUser(db, machine.user_id) : null;
  const materials = new Map(
    await Promise.all(
      handed
        .filter((row) => withMaterials && withConsultations && row.instruction === "start" && row.consultation !== undefined)
        .map(async (row) => [row.session_id, await materialsFor(db, machine.user_id, row.project_id, row.consultation?.materials ?? [], nowMs)] as const),
    ),
  );
  const open = handed.flatMap((row) => (row.instruction === null ? [] : [{ session_id: row.session_id, generation: row.generation, kind: row.instruction, repository: row.repository, branch: row.branch, confirmed: row.confirmed, team_id: row.team_id, ...(startsWithSecrets(row, machine) ? { secrets: true as const } : {}), ...((clis.get(row.session_id)?.length ?? 0) > 0 ? { clis: clis.get(row.session_id) } : {}), ...(withCloudTokens && startsWithClouds(row) ? { cloud_tokens: true as const } : {}), ...(withHandoffs && startsWithHandoff(row) ? { handoff: true as const } : {}), ...(row.instruction === "run" && row.continued_run !== undefined ? { issue: row.continued_run.issue } : {}), ...(row.instruction === "start" && language !== null ? { language } : {}), ...(withExtension && row.instruction === "start" ? { context_extension: true as const } : {}), ...(hands.has(row.session_id) ? { handover: hands.get(row.session_id) } : {}), ...(withForces && row.force === true && (row.instruction === "stop" || row.instruction === "delete") ? { force: true as const } : {}), ...(moving.includes(row) ? { carry: true as const } : {}), ...(withConsultations && row.consultation !== undefined ? { consultation: { ...withoutMaterials(row.consultation), web: true }, ...(materials.has(row.session_id) ? { materials: materials.get(row.session_id) } : {}), ...(row.instruction === "push" && row.push !== undefined ? { commit: row.push.commit, ...(row.push.base === undefined ? {} : { base: row.push.base }) } : {}) } : {}) }]));
  const teams = [...new Set(open.map((i) => i.team_id as Id<"team">))];
  const usable = await Promise.all(teams.map(async (id) => teamEnabled(machine, id) && (await seatOf(db, id, machine.user_id as Id<"usr">)) !== null));
  const enabled = teams.filter((_, index) => usable[index]);
  if (withTeams) return { instructions: open, enabled_team_ids: enabled };
  return { instructions: open.filter((i) => i.kind !== "start" || enabled.includes(i.team_id as Id<"team">)).map(({ team_id: _team, ...i }) => i) };
}

const ENDED: Patch = { step: null, problem: null, instruction: null };

// 知らせごとの、当てられる指示の種類。載っていない知らせ（段階と失敗）は、どの指示にも当てる
const REPORT_INSTRUCTION: Partial<Record<SessionReport["kind"], readonly SessionContainerRow["instruction"][]>> = { running: ["start", "unpause"], stopped: ["stop"], deleted: ["delete"], unsaved: ["delete"], pushed: ["push"], run_started: ["run"], handed: ["hand"], paused: ["pause"] };

// 知らせを行に当てる。指示の種類と合わない知らせは null
function afterReport(row: SessionContainerRow, report: SessionReport, now: string): Patch | "deleted" | null {
  const required = REPORT_INSTRUCTION[report.kind];
  if (required !== undefined && !required.includes(row.instruction)) return null;
  switch (report.kind) {
    case "step":
      return { step: report.step };
    case "paused":
      return { ...ENDED, state: "paused" };
    case "running":
      // 凍った所から続いただけで、渡した組も用意したイメージも変わらない
      if (row.instruction === "unpause") return { ...ENDED, state: "running", unpaused_at: now };
      // 始めるときに今の組をすべて置いた。後から足したものは、ここからの差を知らせる
      return { ...ENDED, state: "running", ...(report.repository === undefined ? {} : { repository_facts: report.repository }), secrets_placed: { revision: row.secrets_revision ?? 0, secret_ids: row.secret_ids ?? [] }, ...(report.live_secrets === true ? { live_secrets: true as const } : {}), ...(report.project_image === undefined ? {} : { project_image: report.project_image }), ...(report.docker_problem === undefined ? {} : { docker_problem: report.docker_problem }) };
    case "stopped":
      return { ...ENDED, state: "stopped", problem: isRestartCancelled(row) ? row.problem : null, unsaved: report.unsaved ?? null, ...(report.left === undefined ? {} : { stop_left: report.left }), ...(report.local_env === undefined ? {} : { stopped_local_env: report.local_env }) };
    case "deleted":
      return "deleted";
    case "unsaved":
      return { ...ENDED, state: report.state, unsaved: report.unsaved };
    case "pushed":
      return row.push === undefined ? null : { ...ENDED, push: { ...row.push, state: "pushed", problem: null } };
    case "handed":
      return row.handover === undefined ? null : { ...ENDED, handover: { ...withoutTexts(row.handover), state: report.problem === null ? "created" : "failed", urls: report.urls, problem: report.problem === null ? null : { code: report.problem.code, text: (redact(report.problem.text) as string).slice(0, SESSION_PROBLEM_TEXT_MAX) } } };
    case "run_started":
      return row.continued_run === undefined ? null : { ...ENDED, continued_run: { ...row.continued_run, state: "started", problem: null, at: now } };
    case "failed":
      return afterFailed(row, report, now);
    case "secrets_placed":
      return null;
  }
}

/** 後から渡したシークレットを会話へ知らせるのに要るもの。userId はマシンの持ち主、clock は会話への文の ID と時刻、audit は知らせたことを残す操作の記録の行 */
export type SecretsGivenNotice = { readonly userId: string; readonly clock: Clock; readonly audit: AskAudit };

/**
 * 動いているセッションへ後から渡した組を置けた知らせ（secrets.md の「届ける道」「会話への知らせ」）。置けた版を行に残し、足したもの（addedSecrets）の名前・種類・用途を、
 * オーガナイザーとバトラーの今の会話へ、仕組みが組んだ文（出所 secrets_given）で送り、知らせた ID を行に足す。行の今の版と違う知らせ（置いた後にまた足した）は受けず、次の届け直しで知らせる
 */
async function placedSecrets(db: Db, row: SessionContainerRow, report: Extract<SessionReport, { kind: "secrets_placed" }>, nowMs: number, notice: SecretsGivenNotice | undefined): Promise<"recorded" | "closed"> {
  if (row.state !== "running" || row.secrets_revision !== report.revision || (row.secrets_placed?.revision ?? 0) >= report.revision) return "closed";
  const given = notice === undefined ? [] : await addedSecrets(db, notice.userId, row);
  const added = given.map((secret) => secret.secret_id);
  const noticed = row.secrets_noticed ?? [];
  const writes: TransactItem[] = [];
  let sent = false;
  const text = secretsGivenText(given, noticed, report.missing_clis);
  if (notice !== undefined && text !== null) {
    const sessions = await readSessions(db, row.machine_id as Id<"mch">);
    const conversations = (["organizer", "butler"] as const).flatMap((role) => conversationOf(row, sessions, nowMs, role) ?? []);
    sent = conversations.length > 0;
    writes.push(...conversations.flatMap((conversation) => askConversationWrites({ machineId: row.machine_id as Id<"mch">, conversation, text, origin: "secrets_given", clock: notice.clock, audit: notice.audit })));
  }
  const told = sent ? { secrets_noticed: [...noticed.filter((id) => !added.includes(id)), ...added].slice(-SESSION_SECRETS_MAX) } : {};
  writes.push(patched(row, { secrets_placed: { revision: report.revision, secret_ids: row.secret_ids ?? [], ...(row.consultation === undefined || row.secrets_revised_at === undefined ? {} : { at: row.secrets_revised_at }) }, ...told }, new Date(nowMs).toISOString()));
  if (!(await writeAtomically(db, writes)).ok) throw new Error("セッションのコンテナの行の書き込みが外れた");
  return "recorded";
}

// 失敗の知らせを行に当てる。理由の文は伏せ字にして長さを切る
function afterFailed(row: SessionContainerRow, report: Extract<SessionReport, { kind: "failed" }>, now: string): Patch | null {
  const problem = { code: report.problem.code, text: (redact(report.problem.text) as string).slice(0, SESSION_PROBLEM_TEXT_MAX) };
  // push の失敗では、セッションは動いたままである
  if (row.instruction === "push") return row.push === undefined ? null : { ...ENDED, push: { ...row.push, state: "failed", problem } };
  // 渡せなくても、セッションは動いたままである
  if (row.instruction === "hand") return row.handover === undefined ? null : { ...ENDED, handover: { ...withoutTexts(row.handover), state: "failed", problem } };
  // 続きを始められなくても、セッションは動いたままである
  if (row.instruction === "run") return row.continued_run === undefined ? null : { ...ENDED, continued_run: { ...row.continued_run, state: "failed", problem, at: now } };
  // 一時停止と、そこからの再開に失敗したら、nd ランタイムは元の形へ戻している。戻せなかったときは、ハートビートの実際の状態で行を合わせる
  if (row.instruction === "pause") return { ...ENDED, state: "running", problem };
  if (row.instruction === "unpause") return { ...ENDED, state: "paused", problem };
  return { state: "failed", step: report.step, problem, instruction: null };
}

// 再起動の途中に止まった知らせを受けたら、止めている間に変わりうる席・プロジェクト・使用するチームを今の値で照らす（session-restarts.md）
async function restartChecked(db: Db, row: SessionContainerRow, after: Patch, userId: string | undefined, now: string): Promise<Patch> {
  if (after.state !== "stopped") return after;
  const machine = userId === undefined ? null : await readMachine(db, userId as Id<"usr">, row.machine_id as Id<"mch">);
  const allowed = machine === null ? { reason: "not_found" } : await allowedRepository(db, machine, row.project_id, row.repository);
  return afterRestartStop(row, after, allowed, now) as Patch;
}

// 知らせ 1 つの後に、行へ当てる変更。前の世代の指示と、もう終わった指示の知らせは null
async function reportedChange(db: Db, row: SessionContainerRow, report: SessionReport, userId: string | undefined, now: string): Promise<Patch | "deleted" | null> {
  if (row.generation !== report.generation || row.instruction === null) return null;
  const reported = afterReport(row, report, now);
  if (reported === null || reported === "deleted") return reported;
  const checked = row.restart_at === undefined ? reported : await restartChecked(db, row, reported, userId, now);
  // 移動済みの行は、止めても消しそこねても移動済みのままにする
  return row.moved_to === undefined || checked.state === undefined ? checked : { ...checked, state: "moved" };
}

// 動いたか失敗した知らせの、まだ起こしてよいかを確かめていない移す元。無ければ null
const reportedSource = async (db: Db, row: SessionContainerRow, report: SessionReport): Promise<SessionContainerRow | null> => (report.kind === "running" || report.kind === "failed" ? await openSourceOf(db, row) : null);

// 知らせで行から消す印。再起動の印は、状態の変わる知らせ（止まった・失敗）で消す。支度の段階の知らせでは残す（消すと、止まった後に再開しない）
function endedMarks(row: SessionContainerRow, report: SessionReport, after: Patch): (keyof Patch)[] {
  const marks: (keyof Patch)[] = [];
  // 一時停止からの再開は、始めたときの印を変えない
  if (row.instruction === "unpause") return marks;
  if (report.kind === "running" && report.live_secrets !== true && row.live_secrets === true) marks.push("live_secrets");
  if (report.kind === "running" && report.project_image === undefined && row.project_image !== undefined) marks.push("project_image");
  if (report.kind === "running" && report.docker_problem === undefined && row.docker_problem !== undefined) marks.push("docker_problem");
  if (row.restart_at !== undefined && after.state !== undefined) marks.push("restart_at");
  return marks;
}

// 消さない知らせの書き込み。移す先の失敗は、移す元の行と一緒に書く
const changedWrites = (row: SessionContainerRow, report: SessionReport, after: Patch, source: SessionContainerRow | null, now: string): readonly TransactItem[] =>
  source === null ? [patched(row, after, now, endedMarks(row, report, after))] : failedMoveWrites(source, row, { step: after.step ?? null, problem: after.problem ?? null }, now);

// 受けた知らせを 1 つずつ書く。前の世代の指示と、もう終わった指示の知らせは closed で返す。並んだ書き込みに外れたら投げる（マシンが同じ要求を送り直す）
export async function sessionReportsCreate(db: Db, machineId: Id<"mch">, reports: readonly SessionReport[], nowMs: number, editors?: EditorAccess, notice?: SecretsGivenNotice, log?: Logger): Promise<("recorded" | "closed")[]> {
  const now = new Date(nowMs).toISOString();
  const record = async (report: SessionReport): Promise<"recorded" | "closed"> => {
    const row = await readContainer(db, machineId, report.session_id);
    if (row === null) return "closed";
    // 置けた知らせは指示に当てない。動いている間に届く
    if (report.kind === "secrets_placed") return row.generation === report.generation ? await placedSecrets(db, row, report, nowMs, notice) : "closed";
    const after = await reportedChange(db, row, report, notice?.userId, now);
    const source = await reportedSource(db, row, report);
    // 起こしてよいかを確かめていない移す先の、動いた知らせは受けない
    if (after === null || (source !== null && report.kind === "running")) return "closed";
    const isDeleted = after === "deleted";
    if (isDeleted) await purgeSession(db, row, notice?.userId);
    const items = isDeleted ? await deletedWrites(db, row) : changedWrites(row, report, after, source, now);
    if (!(await writeAtomically(db, items)).ok) throw new Error("セッションのコンテナの行の書き込みが外れた");
    const ended = isDeleted ? null : restartEnd(row, after);
    if (ended !== null) log?.warn("再起動したセッションが、再開せずに止まったままになった", { machine_id: machineId, session_id: row.session_id, force: row.force === true, ...ended });
    // 止まった・消えた・動かなくなったセッションのエディターと手元の Chrome への接続を切る（停止の経路によらない）。一時停止では切らない
    if (isDeleted || (after.state !== undefined && after.state !== "running" && after.state !== "paused")) await closeLinks({ access: editors, db, nowMs, log }, machineId, (opener) => opener.session_id === report.session_id, "session");
    return "recorded";
  };
  const results: ("recorded" | "closed")[] = [];
  for (const report of reports) results.push(await record(report));
  return results;
}
