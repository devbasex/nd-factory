import { SESSION_NUMBER_ENTRIES_MAX, SESSION_PROJECT_REPOSITORIES_MAX, SESSION_PROJECT_SECRETS_MAX, type ReadableSessionsOf, type SessionDocumentPlace, type SessionNumbersOf, type SessionPluginsOf, type SessionProjectOf, type SharedDocumentPlace } from "@nd-factory/contracts/machine-endpoint";
import { PLUGINS_MAX, RESERVED_PLUGIN_NAMES } from "@nd-factory/contracts/plugins";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import { PLUGIN_PREFIX, pluginCodec } from "@nd-factory/contracts/rows/users";
import { toolLabelOf } from "@nd-factory/contracts/secret-tools";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { supportsFeature } from "../../machines/features.ts";
import { readMachine, readOwnerMachines } from "../../machines/rows.ts";
import { isInScope } from "../../plugins/scope.ts";
import { loadAll, loadProject, repositoriesOf } from "../../projects/rows.ts";
import { readContainers } from "../consultations.ts";
import { givenSecrets } from "../session-secrets.ts";
import { stateForRuntime } from "../session-pauses.ts";
import { developmentRefused } from "./starts.ts";
import { isActive, isMissionRow, seatlessOf, seatlessSessions } from "./rows.ts";

/** 一覧を上限で切り、載せなかった残りの数を添える。切らなければ、残りの数は undefined */
function cutTo<T>(list: readonly T[], limit: number): { readonly kept: readonly T[]; readonly remaining: number | undefined } {
  return { kept: list.slice(0, limit), remaining: list.length > limit ? list.length - limit : undefined };
}

// ハートビートの応答でセッションへ渡す一覧（共有文書の置き場・プラグイン・プロジェクトの設定・短いセッション ID）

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

// 渡したセッションのうち、持ち主の席があり、プロジェクトがセッションを始めたときのチームのままのもの
async function withSeatedProject(db: Db, userId: Id<"usr">, rows: readonly SessionContainerRow[]): Promise<{ readonly row: SessionContainerRow; readonly project: ProjectRow }[]> {
  const seatless = await seatlessOf(db, userId, rows);
  const projects = new Map(await Promise.all([...new Set(rows.map((row) => row.project_id))].map(async (id) => [id, (await loadProject(db, id))?.row] as const)));
  return rows.flatMap((row) => {
    const project = projects.get(row.project_id);
    return seatless.has(row.session_id) || project === undefined || project.current_team_id !== row.team_id ? [] : [{ row, project }];
  });
}

// 始めるか動いているセッションごとの、使うプラグインと Skill（plugins.md の「1 つを置くまで」）。無効のもの・渡さない名前のもの・プロジェクトが使う範囲に入らないものは載せず、
// 使うものの無いセッションと、持ち主の席が無いチームと、セッションの後でほかのチームへ移ったプロジェクトの分は返さない
export async function sessionPlugins(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }): Promise<SessionPluginsOf[]> {
  const chosen = (await loadAll(db, pluginCodec, `USER#${userId}`, PLUGIN_PREFIX, "users"))
    .map(({ row }) => row)
    .filter(({ enabled, name }) => enabled && !RESERVED_PLUGIN_NAMES.includes(name));
  if (chosen.length === 0) return [];
  const rows = (await readContainers(db, machineId)).filter(isActive);
  return (await withSeatedProject(db, userId, rows)).flatMap(({ row: { session_id, project_id } }) => {
    const { kept, remaining } = cutTo(
      chosen.filter(({ scope }) => isInScope(scope, project_id)),
      PLUGINS_MAX,
    );
    const plugins = kept.map(({ name, repository, path, commit_sha, manifest }) => ({ name, repository, path, commit_sha, ...(manifest === undefined ? {} : { manifest }) }));
    return plugins.length === 0 ? [] : [{ session_id, plugins, ...(remaining === undefined ? {} : { plugins_remaining: remaining }) }];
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
      const secrets = cutTo(machine === null ? [] : await givenSecrets(db, machine, row), SESSION_PROJECT_SECRETS_MAX);
      const listedRepositories = cutTo(
        [...repositories].sort((a, b) => Number(b.primary) - Number(a.primary) || a.added_at.localeCompare(b.added_at)),
        SESSION_PROJECT_REPOSITORIES_MAX,
      );
      return {
        session_id: row.session_id,
        project: {
          name,
          // 真なら、nd ランタイムは計画・引継ぎの写し・サブリポジトリの取得をしない
          consultation: machine === null ? row.consultation !== undefined : developmentRefused(row, machine) !== null,
          repositories: listedRepositories.kept.map(({ github_repo, primary }) => ({ github_repo, primary })),
          ...(listedRepositories.remaining === undefined ? {} : { repositories_remaining: listedRepositories.remaining }),
          secrets: secrets.kept.map(({ row: secret }) => {
            const label = toolLabelOf(secret);
            return { name: secret.name, kind: secret.kind, description: secret.description ?? null, ...(label === null ? {} : { label }) };
          }),
          ...(secrets.remaining === undefined ? {} : { secrets_remaining: secrets.remaining }),
          clouds: row.clouds ?? [],
        },
      };
    }),
  );
}

// 削除の途中・移動済み・移す準備中でないもの
const isKept = (row: SessionContainerRow): boolean => row.state !== "deleting" && row.state !== "moved" && row.moving_to === undefined;

// 始めるか動いているセッションごとの、状態と端末の表示を読んでよい相手（stopped-session-reading.md の「読んでよい相手」）。同じマシン・同じプロジェクトで、
// 同じ人が始めた、残っているセッションだけを載せる。始められなかったもの（failed）も載せる。番号の無いセッションは、指せないので載せない
export async function readableSessions(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }): Promise<ReadableSessionsOf[]> {
  const kept = (await withSeatedProject(db, userId, (await readContainers(db, machineId)).filter(isKept))).map(({ row }) => row);
  const startedBy = (row: SessionContainerRow): string => row.started_by ?? userId;
  return kept.filter(isActive).map((reader) => ({
    session_id: reader.session_id,
    sessions: kept.flatMap((row) =>
      row.short_id === undefined || row.session_id === reader.session_id || row.project_id !== reader.project_id || startedBy(row) !== startedBy(reader) ? [] : [{ session_id: row.session_id, short_id: row.short_id }],
    ),
  }));
}

// 一覧の組。相談のセッションは持ち主だけのリポジトリなので、チームのセッションとは混ぜない
const numberGroupOf = (row: SessionContainerRow): string => (row.consultation === undefined ? `team:${row.team_id}` : "consultation");

// 始めるか動いているセッションごとの、自分の短いセッション ID と、同じ組の持ち主のセッション（ほかのマシンの分も含む）の一覧（session-claude.md の「短いセッション ID」）。
// 持ち主の席が無いチームのセッションと、番号の無いセッションは返さず、一覧にも載せない。
// 指示を送る先を選べるように、ミッションのセッションには持ち主の席のあるチームのセッションの全部を、ほかのセッションには組によらずミッションのセッションを載せる（session-messages.md）
export async function sessionNumberLists(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }): Promise<SessionNumbersOf[]> {
  const machines = (await readOwnerMachines(db, userId)).filter((m) => m.state !== "deleted");
  const all = (await Promise.all(machines.map((m) => readContainers(db, m.machine_id))))
    .flat()
    .flatMap((row) => (row.short_id === undefined || !isKept(row) ? [] : [{ row, shortId: row.short_id }]))
    .sort((a, b) => b.shortId - a.shortId);
  const own = all.filter(({ row }) => row.machine_id === machineId && isActive(row));
  const readsPause = machines.some((machine) => machine.machine_id === machineId && supportsFeature(machine, "pause"));
  const seatless = await seatlessOf(db, userId, (own.some(({ row }) => isMissionRow(row)) ? all : all.filter((one) => own.includes(one) || isMissionRow(one.row))).map(({ row }) => row));
  return own.flatMap(({ row, shortId }) => {
    if (seatless.has(row.session_id)) return [];
    // 載せてよいものに絞ってから切る。席の無いチームなどの見せないものを、残りの数に入れない
    const { kept, remaining } = cutTo(
      all.filter((other) => other.row.session_id !== row.session_id && !seatless.has(other.row.session_id) && (isMissionRow(row) || isMissionRow(other.row) || numberGroupOf(other.row) === numberGroupOf(row))),
      SESSION_NUMBER_ENTRIES_MAX,
    );
    const sessions = kept.map(({ row: { name, repository, branch, state }, shortId: id }) => ({ short_id: id, name: name ?? null, repository, branch, state: stateForRuntime(state, readsPause) }));
    return [{ session_id: row.session_id, numbers: { short_id: shortId, sessions, ...(remaining === undefined ? {} : { sessions_remaining: remaining }) } }];
  });
}
