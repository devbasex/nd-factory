import { type MachineRow, missionBranch, SESSION_CONTAINERS_MAX, type SessionContainerRow, sessionContainerWriterOf } from "@nd-factory/contracts/rows/local";
import { type ProjectRow, repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { stateOf } from "../../machines/limits.ts";
import { isResting } from "../../machines/machine-stops.ts";
import { supportsFeature } from "../../machines/features.ts";
import { teamEnabled, teamsUnchanged } from "../../machines/rows.ts";
import { loadAll, loadProject, projectPk } from "../../projects/rows.ts";
import { seatOf } from "../../teams/seats-of.ts";
import { timeZoneOfUser } from "../../users/profile.ts";
import type { LocalDeps } from "../deps.ts";
import { readContainers } from "../consultations.ts";
import { startedName } from "../session-names.ts";
import { nextSessionNumber, readSessionNumber, sessionNumberWrite } from "../session-numbers.ts";
import { readsOwnLocal } from "../visibility.ts";
import { NOT_FOUND, accepted, automaticBy, refuse } from "./rows.ts";
import { failedAtLimit } from "../../teams/rules.ts";

// セッションを始めてよいかの確かめと、始める行を足す書き込み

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

export type Startable = { readonly teamId: string; readonly repository: RepositoryRow; readonly project: ProjectRow; readonly checks: readonly TransactItem[] };

// 始める・再開するときの照らしに要るもの。マシンの要求の処理からも通す
export type CheckContext = Pick<HandlerContext, "db" | "clock">;

// 始める・再開するときの照らし。
// 確定のときも同じであることを、トランザクションの条件にする。projectVersion を渡すと、並んだ 2 つの開始の片方だけが通る
export async function startable(ctx: CheckContext, machine: MachineRow, projectId: string, repository: string, projectVersion?: number): Promise<Startable | HandlerOutput> {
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
export const privateCheck = (deps: LocalDeps, repository: RepositoryRow) => async (): Promise<boolean> => (await deps.isPrivateRepository?.(repository)) === true;

// 行を作り、マシンへ始める指示を残す。短いセッション ID を 1 つ付ける（並んだ採番に外れたら、読み直して組み直す）。
// 名前を決めずに始めたら、リポジトリの名前と始めた時刻（持ち主の時刻帯）を名前にする
export async function addContainer(ctx: HandlerContext, machine: MachineRow, can: Startable, over: Pick<SessionContainerRow, "project_id" | "branch" | "name" | "consultation" | "secret_ids" | "account_secrets_seen" | "account_group" | "account_group_inherited" | "clouds" | "continue_from" | "first_message" | "first_message_from" | "mission_session_id" | "connector_team_id">): Promise<HandlerOutput> {
  // マシンを引けた主体（ownMachine）と同じ確かめ。始めた人の ID を持つ主体だけに絞る
  if (!readsOwnLocal(ctx.principal)) return NOT_FOUND;
  const held = (await readContainers(ctx.db, machine.machine_id)).length;
  if (held >= SESSION_CONTAINERS_MAX) return { result: failedAtLimit(409, "session_containers_full", held, SESSION_CONTAINERS_MAX), writes: [] };
  const numbered = await readSessionNumber(ctx.db, machine.user_id);
  const shortId = nextSessionNumber(numbered);
  const now = ctx.clock.iso();
  const name = over.name ?? startedName(can.repository.github_repo, now, await timeZoneOfUser(ctx.db, machine.user_id));
  const sessionId = newId("ses", ctx.clock);
  const row: Omit<SessionContainerRow, "incarnation" | "schema_version"> = {
    version: 1,
    machine_id: machine.machine_id,
    session_id: sessionId,
    started_by: ctx.principal.userId,
    team_id: can.teamId,
    // GitHub の綴りにそろえる
    repository: can.repository.github_repo,
    ...over,
    ...automaticBy(ctx.principal),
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
  return accepted(row, [putIfAbsent({ table: "local", item: rowToCreate(sessionContainerWriterOf(row), row), onConflict: "fail" }), sessionNumberWrite(machine.user_id, numbered, shortId, "rebuild"), ...can.checks]);
}

// 相談を始める・再開してよいか。前の版の nd ランタイムは、相談のコンテナに GitHub のログインを渡してしまう。
// 差分を送らない版でも相談はできるので断らない。書き込みは、差分を照らせる版だけに指示する（consultations.push）
// 材料を選んだ相談は、写しを作れない版では始めない（選んだ材料が黙って落ちる）
export function consultationRefused(machine: MachineRow, materials: readonly string[] = []): HandlerOutput | null {
  if (!supportsFeature(machine, "consultation")) return refuse(409, "runtime_outdated");
  if (materials.length > 0 && !supportsFeature(machine, "consultation_materials")) return refuse(409, "runtime_outdated");
  return null;
}

/**
 * 計画・キュー・設定の取り込みなど、開発のセッションだけの操作を断る答え。受けてよければ null。テーマの相談は、開発の工程を流さないので、無いときと同じに断る。
 * ミッションのセッションは、開発のセッションと同じ始め方を通す版の nd ランタイムのマシンにあるときだけ受ける（docs/nd-factory/mission-freedom.md の「新しい形」）
 */
export function developmentRefused(row: Pick<SessionContainerRow, "consultation">, machine: Pick<MachineRow, "runtime_version" | "runtime_features">): HandlerOutput | null {
  if (row.consultation === undefined) return null;
  if (row.consultation.mission !== true) return NOT_FOUND;
  return supportsFeature(machine, "mission_development") ? null : refuse(409, "runtime_outdated");
}
