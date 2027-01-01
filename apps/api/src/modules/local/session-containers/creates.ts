import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import type { AccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import type { ContinueFrom, MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { supportsFeature } from "../../machines/features.ts";
import { firstGuideWrites } from "../../first-guides/index.ts";
import { readEveryMachine } from "../../machines/rows.ts";
import { readContainers } from "../consultations.ts";
import type { LocalDeps } from "../deps.ts";
import { areRepositoriesDeferred } from "../../operate.ts";
import { ownMachine } from "../inputs.ts";
import { chooseClouds } from "../session-clouds.ts";
import { chooseSecrets } from "../session-secrets.ts";
import { continuedFrom } from "../session-handoffs.ts";
import { columnsToStart, whenGroupsOn } from "../../secrets/account-group-choices.ts";
import { missionSender } from "../missions.ts";
import { NOT_FOUND, isActive, refuse } from "./rows.ts";
import { type Startable, addContainer, privateCheck, startable } from "./starts.ts";
import { stopWrites } from "./stops.ts";

// 新しいセッションを始める操作

type CreateItem = { readonly project_id: string; readonly machine_id: string; readonly repository: string; readonly branch?: string; readonly name?: string; readonly secret_ids?: readonly string[]; readonly clouds?: readonly CloudName[]; readonly continue_from?: ContinueFrom; readonly first_message?: string; readonly account_group?: AccountGroupRef };

// 始めたミッションのセッション。本人が始めたか、どのセッションの AI か分からなければ、残さない
const originMission = (principal: Principal): Pick<SessionContainerRow, "mission_session_id"> => (principal.kind === "mission" && principal.sessionId !== null ? { mission_session_id: principal.sessionId } : {});

// 頼みのうち、決めたものだけを持つ列。渡すシークレットとクラウドは、確かめた後のもの
const chosenColumns = ({ name, continue_from }: CreateItem, secretIds: readonly string[], clouds: readonly CloudName[]): Pick<SessionContainerRow, "name" | "secret_ids" | "clouds" | "continue_from"> => ({
  ...(name === undefined ? {} : { name }),
  ...(secretIds.length === 0 ? {} : { secret_ids: [...secretIds] }),
  ...(clouds.length === 0 ? {} : { clouds: [...clouds] }),
  ...(continue_from === undefined ? {} : { continue_from }),
});

// 最初の文の列。送り元の分からない AI の文は残さず、null を返す。文が無ければ、送り元が分からなくても始められる
async function firstMessageColumns(ctx: HandlerContext, text: string | undefined): Promise<Pick<SessionContainerRow, "first_message" | "first_message_from"> | null> {
  if (text === undefined) return {};
  const sender = await missionSender(ctx);
  if (sender === null) return null;
  return { first_message: text, ...(sender.from_session === undefined ? {} : { first_message_from: sender.from_session }) };
}

const createHandler = (given: LocalDeps): Handler => async (raw, ctx) => {
  // 設定の案を受けるときは、非公開かを GitHub に聞かない。渡すシークレットとクラウドは、確定のときに決まる
  const { isPrivateRepository: _, ...unasked } = given;
  const deps: LocalDeps = areRepositoriesDeferred(ctx) ? unasked : given;
  const item = raw as CreateItem;
  const machine = await ownMachine(ctx, item.machine_id);
  if (machine === null) return NOT_FOUND;
  const can = await startable(ctx, machine, item.project_id, item.repository);
  if ("result" in can) return can;
  const grouped = await columnsToStart(ctx, item.account_group);
  if (grouped === null) return NOT_FOUND;
  const secrets = await chooseSecrets(ctx.db, { userId: machine.user_id, projectId: item.project_id, teamId: can.teamId, accountGroup: grouped.account_group }, can.repository, item.secret_ids, deps.isPrivateRepository);
  if (!secrets.ok) return { result: secrets, writes: [] };
  const clouds = await chooseClouds(can.project, item.clouds, privateCheck(deps, can.repository));
  if (!clouds.ok) return refuse(409, clouds.reason);
  const continued = item.continue_from === undefined ? null : await continueWrites(ctx, machine, can, item.project_id, item.continue_from);
  if (continued !== null && "result" in continued) return continued;
  const message = await firstMessageColumns(ctx, item.first_message);
  if (message === null) return NOT_FOUND;
  const added = await addContainer(ctx, machine, can, { project_id: item.project_id, branch: item.branch ?? null, ...grouped, ...originMission(ctx.principal), ...chosenColumns(item, secrets.ids, clouds.clouds), ...message });
  if (!added.result.ok) return added;
  const guide = (await hasProjectSession(ctx, machine)) ? [] : await firstGuideWrites(ctx.db, machine.user_id, ctx.clock.iso());
  return { ...added, writes: [...added.writes, ...(continued ?? []), ...guide] };
};

// 持ち主のどれかのマシンに、プロジェクトのセッションがあるか。相談とミッションのセッションは数えない。多くの人は、始めるマシンの行だけで決まる
async function hasProjectSession(ctx: HandlerContext, machine: MachineRow): Promise<boolean> {
  const isOnMachine = async (machineId: string): Promise<boolean> => (await readContainers(ctx.db, machineId)).some((row) => row.consultation === undefined);
  if (await isOnMachine(machine.machine_id)) return true;
  const others = (await readEveryMachine(ctx.db, machine.user_id as Id<"usr">)).filter(({ machine_id }) => machine_id !== machine.machine_id);
  return (await Promise.all(others.map(({ machine_id }) => isOnMachine(machine_id)))).includes(true);
}

// 前のセッションから続ける（#1162）。選んだ文書の写しが確定まで残っていることの条件と、前のセッションが準備の途中か動いていれば、
// 新しいセッションの行と同じトランザクションで残す停止の指示。止め方は今の停止と同じで、前のセッションは消さない
async function continueWrites(ctx: HandlerContext, machine: MachineRow, can: Startable, projectId: string, from: ContinueFrom): Promise<readonly TransactItem[] | HandlerOutput> {
  if (!supportsFeature(machine, "handoff")) return refuse(409, "runtime_outdated");
  const found = await continuedFrom(ctx.db, machine.user_id, { projectId, teamId: can.teamId, repository: can.repository.github_repo }, from, ctx.clock.epochMs());
  if (found === null) return refuse(409, "handoff_not_found");
  return [found.check, ...(isActive(found.session) ? stopWrites(found.session, ctx.clock.iso()) : [])];
}

export const createHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_containers.create": whenGroupsOn(deps.flags ?? { isOn: async () => false }, createHandler(deps)),
});
