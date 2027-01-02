import type { AccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { branchName, type Consultation, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { supportsFeature } from "../../machines/features.ts";
import { readOwnerMachines } from "../../machines/rows.ts";
import { repositoriesOf, workProjectOf } from "../../projects/rows.ts";
import { seatOf } from "../../teams/seats-of.ts";
import type { LocalDeps } from "../deps.ts";
import { readContainers } from "../consultations.ts";
import { ownMachine } from "../inputs.ts";
import { isMovedAway } from "../rows.ts";
import { diffRefusal, readDiff } from "../consultation-diffs.ts";
import { type HandItem, handoverOf } from "../handovers.ts";
import { materialsVisible } from "../consultation-materials.ts";
import { type Change, changeHandler } from "./changes.ts";
import { NOT_FOUND, STATE_MISMATCH, accepted, instruct, refuse } from "./rows.ts";
import { whenFlagOn } from "../../saas/index.ts";
import { columnsToStart, whenGroupsOn } from "../../secrets/account-group-choices.ts";
import { accountSeen } from "./secrets.ts";
import { addContainer, consultationRefused, startable } from "./starts.ts";
import { resume } from "./resumes.ts";

// 相談の操作

type ConsultItem = { readonly project_id: string; readonly theme_id?: string; readonly name?: string; readonly machine_id: string; readonly folder?: string; readonly materials?: readonly string[]; readonly account_group?: AccountGroupRef; readonly connector_team_id?: string };

/** 相談の印から、選んだ材料を除いたもの */
export const withoutMaterials = ({ materials: _materials, ...rest }: Consultation): Consultation => rest;

type Grouped = NonNullable<Awaited<ReturnType<typeof columnsToStart>>>;

// コネクタに使うチームの列。省くと「なし」で、列を付けない。席の無いチームは、あることを知らせないよう、無いチームと同じに断る
async function connectorTeamColumns(ctx: HandlerContext, userId: string, teamId: string | undefined): Promise<Pick<SessionContainerRow, "connector_team_id"> | null> {
  if (teamId === undefined) return {};
  return (await seatOf(ctx.db, teamId as Id<"team">, userId as Id<"usr">)) === null ? null : { connector_team_id: teamId as Id<"team"> };
}

// 相談を始めるマシンと、仕事のプロジェクトの版と、指したアカウントグループの列。どれかを指せなければ null
async function placeToConsult(ctx: HandlerContext, item: ConsultItem): Promise<{ readonly machine: MachineRow; readonly projectVersion: number; readonly grouped: Grouped } | null> {
  const machine = await ownMachine(ctx, item.machine_id);
  if (machine === null) return null;
  // 先に版を読む。並んで始まった相談があれば、確定の条件に外れて読み直す
  const work = await workProjectOf(ctx.db, machine.user_id);
  if (work?.row.project_id !== item.project_id) return null;
  // 見えないプロジェクトは、あることを知らせないよう、無いときと同じに断る
  if (item.materials !== undefined && !(await materialsVisible(ctx.db, machine.user_id, item.project_id, item.materials))) return null;
  const grouped = await columnsToStart(ctx, item.account_group);
  return grouped === null ? null : { machine, projectVersion: work.row.version, grouped };
}

// 同じテーマの相談がどのマシンかにあれば、それを再開して返す。無ければ null
async function continued(deps: LocalDeps, ctx: HandlerContext, userId: string, item: ConsultItem, grouped: Grouped): Promise<HandlerOutput | null> {
  const isSameTheme = (row: SessionContainerRow) => row.consultation?.theme_id === item.theme_id && row.project_id === item.project_id && !isMovedAway(row) && row.moving_to === undefined;
  for (const own of (await readOwnerMachines(ctx.db, userId as Id<"usr">)).filter((m) => m.state !== "deleted")) {
    const row = (await readContainers(ctx.db, own.machine_id)).find(isSameTheme);
    if (row === undefined) continue;
    // 始めた後は変えられないので、別のアカウントグループを指した続きは受けない
    if (item.account_group !== undefined && row.account_group !== grouped.account_group) return STATE_MISMATCH;
    return resume(deps)(row, ctx, own, item.materials === undefined ? {} : { materials: item.materials });
  }
  return null;
}

// 新しいセッションに残す、相談の印。テーマを指さなければ、ミッションのセッションとしてテーマを作る
function consultationToStart(ctx: HandlerContext, { theme_id, folder, materials = [] }: ConsultItem) {
  const theme = theme_id === undefined ? { theme_id: newId("thm", ctx.clock), mission: true as const } : { theme_id };
  return { theme, consultation: { ...theme, ...(folder === undefined ? {} : { folder }), ...(materials.length === 0 ? {} : { materials: [...materials] }) } };
}

// テーマの相談を始める。どのマシンかにあれば、それを再開して返す。仕事のリポジトリでないプロジェクトは、無いときと同じに断る。
// テーマを指さなければ、ミッションのセッションをいつも新しく始める（docs/nd-factory/mission-work.md の「セッションとしてのミッションモード」）。
// ブランチは選ばせず、既定のブランチから mission/<セッションの ID> を起こす。ミッションのセッションを扱えない版のマシンでは始めない
const consultHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ConsultItem;
    const place = await placeToConsult(ctx, item);
    if (place === null) return NOT_FOUND;
    const { machine, projectVersion, grouped } = place;
    const isMission = item.theme_id === undefined;
    // コネクタに使うチームを持つのは、ミッションのセッションだけ
    if (!isMission && item.connector_team_id !== undefined) return STATE_MISMATCH;
    const connectorTeam = await connectorTeamColumns(ctx, machine.user_id, item.connector_team_id);
    if (connectorTeam === null) return NOT_FOUND;
    if (isMission && !supportsFeature(machine, "mission")) return refuse(409, "runtime_outdated");
    const found = isMission ? null : await continued(deps, ctx, machine.user_id, item, grouped);
    if (found !== null) return found;
    const primary = (await repositoriesOf(ctx.db, item.project_id)).find((r) => r.row.primary);
    if (primary === undefined) return refuse(409, "repo_not_in_project");
    // 文書を読むブランチで相談する。決めていなければ、リポジトリの既定のブランチ。ミッションのセッションは、始めるときにセッションのブランチに替える
    const branch = branchName.nullable().safeParse(isMission ? null : (primary.row.doc_branch ?? null));
    if (!branch.success) return refuse(409, "version_not_found");
    const can = await startable(ctx, machine, item.project_id, primary.row.github_repo, projectVersion);
    if ("result" in can) return can;
    const refused = consultationRefused(machine, item.materials ?? []);
    if (refused !== null) return refused;
    const { theme, consultation } = consultationToStart(ctx, item);
    const seen = await accountSeen(ctx.db, machine.user_id, { consultation: theme, ...grouped });
    return addContainer(ctx, machine, can, { project_id: item.project_id, branch: branch.data, ...(item.name === undefined ? {} : { name: item.name }), ...grouped, ...seen, ...connectorTeam, consultation });
  };

// コネクタに使うチームを指す要求だけを、トグル connectors の下に置く。指さない分は前と同じに通す
function startConsultation(deps: LocalDeps): Handler {
  const flags = deps.flags ?? { isOn: async () => false };
  const plain = whenGroupsOn(flags, consultHandler(deps));
  const withTeam = whenFlagOn(flags, "connectors", plain);
  return (raw, ctx) => ((raw as ConsultItem).connector_team_id === undefined ? plain : withTeam)(raw, ctx);
}

// 人が確かめたコミットを push する指示を残す。動いている相談だけが受ける。人が読んだのは最後に届いた差分なので、そのコミットと違えば読み直しを求め、
// GitHub のブランチが先へ進んでいれば、取り込んで作り直すまで書かない。nd ランタイムは、GitHub の先端が差分の元と同じときだけ push する
const push: Change = async (row, ctx, machine, { commit }) => {
  if (row.consultation === undefined || commit === undefined) return NOT_FOUND;
  if (row.instruction === "push" && row.push?.commit === commit) return accepted(row);
  if (row.state !== "running" || row.instruction !== null) return STATE_MISMATCH;
  // 差分を送らない版では、人が差分を読めず、読んだ差分の元と GitHub の先端を照らさずに push してしまう
  if (!supportsFeature(machine, "consultation_diff")) return refuse(409, "runtime_outdated");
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

export const consultationHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "consultations.create": startConsultation(deps),
  "consultations.push": changeHandler(push),
  "consultations.hand": changeHandler(hand(deps)),
});
