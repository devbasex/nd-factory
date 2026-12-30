import type { SessionMembersAsk, SessionMembersOf } from "@nd-factory/contracts/machine-endpoint";
import type { OperationName } from "@nd-factory/contracts/operations";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { machineKey } from "@nd-factory/contracts/rows/local";
import { cond, writeOne } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { readOwnerMachines } from "../machines/rows.ts";
import { loadProject, personOf } from "../projects/rows.ts";
import { createSeatsOf, readTeamSeats } from "../teams/seats-of.ts";
import { readContainers } from "./consultations.ts";
import { linkedGithubUsers } from "./own-issues.ts";
import { isActive } from "./session-containers/rows.ts";

// セッションに渡す、チームのメンバーの GitHub の利用者 ID の一覧（docs/nd-factory/detail/session-claude.md の「チームのメンバーの一覧」。#3608）。
// 一覧の版はマシンの行に置く。ハートビートが必ず読む行なので、版を比べるだけなら読み取りが増えない

type Members = { readonly userIds: ReadonlySet<string>; readonly listed: NonNullable<SessionMembersOf["members"]> };

/** チームに席を持つ全員の、つないだ GitHub の数値の ID と、つないでいない人数 */
async function membersOf(db: Db, teamId: Id<"team">): Promise<Members> {
  const userIds = (await readTeamSeats(db, teamId)).map(({ row }) => row.user_id);
  const linked = await Promise.all(userIds.map((userId) => linkedGithubUsers(db, userId)));
  return { userIds: new Set(userIds), listed: { github_user_ids: linked.flatMap((ids) => ids ?? []).sort(), unlinked: linked.filter((ids) => ids === null).length } };
}

/** 同じ鍵の読み取りを 1 度にする */
function once<K, V>(read: (key: K) => Promise<V>): (key: K) => Promise<V> {
  const found = new Map<K, Promise<V>>();
  return (key) => {
    const value = found.get(key) ?? read(key);
    found.set(key, value);
    return value;
  };
}

/**
 * 始めるか動いているセッションのうち、版の違うものか、確かめ直しを求められたときの全部の一覧。セッションの行のほかは、返すセッションの分だけを読む。
 * 一覧は今プロジェクトを割り当てているチームのもので、持ち主の席がそのチームに無ければ null にする
 */
export async function sessionMembers(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id" | "members_version">, { held, confirm }: SessionMembersAsk): Promise<SessionMembersOf[]> {
  const version = machine.members_version ?? 0;
  const current = new Set(confirm === true ? [] : held.filter((one) => one.version === version).map(({ session_id }) => session_id));
  const rows = (await readContainers(db, machine.machine_id)).filter((row) => isActive(row) && !current.has(row.session_id));
  const projectOf = once((projectId: string) => loadProject(db, projectId));
  const teamOf = once((teamId: Id<"team">) => membersOf(db, teamId));
  return await Promise.all(
    rows.map(async ({ session_id, project_id }) => {
      const teamId = (await projectOf(project_id))?.row.current_team_id;
      const members = teamId === undefined ? null : await teamOf(teamId as Id<"team">);
      return { session_id, version, members: members?.userIds.has(machine.user_id) === true ? members.listed : null };
    }),
  );
}

/** 一覧が変わるチームと、チームから外れる人（外れた後の席からは引けない） */
type Affected = { readonly teamIds: readonly string[]; readonly leaving?: string };
type AffectedOf = (item: Readonly<Record<string, unknown>>, ctx: HandlerContext, out: HandlerOutput) => Promise<Affected>;

const teamsOf = async (db: Db, userId: Id<"usr">): Promise<string[]> => (await createSeatsOf(db)(userId)).map(({ teamId }) => teamId);
const teamsOfProject = async (db: Db, projectId: string): Promise<string[]> => [(await loadProject(db, projectId))?.row.current_team_id ?? []].flat();
const resultOf = ({ result }: HandlerOutput): Readonly<Record<string, unknown>> => (result.ok && "item" in result ? (result.item as Readonly<Record<string, unknown>>) : {});

/** 席・つないだ GitHub・プロジェクトを割り当てたチームを変える操作と、一覧が変わるチーム。確定の前に呼ぶ */
const MEMBER_CHANGES: Readonly<Partial<Record<OperationName, AffectedOf>>> = {
  "invitations.accept": async ({ team_id }) => ({ teamIds: [String(team_id)] }),
  "seats.delete": async ({ team_id, user_id }) => ({ teamIds: [String(team_id)], leaving: String(user_id) }),
  "seats.leave": async ({ team_id }, ctx) => ({ teamIds: [String(team_id)], leaving: personOf(ctx) }),
  "users.delete": async (_item, ctx) => ({ teamIds: await teamsOf(ctx.db, personOf(ctx)), leaving: personOf(ctx) }),
  // つなぐ流れの途中（認可コードの交換）では、まだつながっていない
  "logins.create": async (_item, ctx, out) => ({ teamIds: resultOf(out)["linked"] === true && resultOf(out)["idp"] === "github" ? await teamsOf(ctx.db, personOf(ctx)) : [] }),
  "logins.delete": async ({ idp }, ctx) => ({ teamIds: idp === "github" ? await teamsOf(ctx.db, personOf(ctx)) : [] }),
  // 移す前のチームの人のセッションにも、前の一覧を残さない
  "project_transfers.accept": async ({ team_id }, ctx, out) => ({ teamIds: [String(team_id), ...(await teamsOfProject(ctx.db, String(resultOf(out)["project_id"])))] }),
  "projects.archive": async ({ project_id }, ctx) => ({ teamIds: await teamsOfProject(ctx.db, String(project_id)) }),
};

/** チームに席を持つ人と外れた人の、すべてのマシンの一覧の版を上げる。上げられなかったマシンの数を返す */
async function raiseVersions(db: Db, { teamIds, leaving }: Affected): Promise<number> {
  const seats = await Promise.all([...new Set(teamIds)].map((teamId) => readTeamSeats(db, teamId as Id<"team">)));
  const people = new Set([...seats.flat().map(({ row }) => row.user_id as string), ...(leaving === undefined ? [] : [leaving])]);
  const machines = (await Promise.all([...people].map((userId) => readOwnerMachines(db, userId as Id<"usr">)))).flat();
  const raised = await Promise.allSettled(
    machines.map((machine) =>
      writeOne(db, {
        table: "local",
        op: "update",
        key: machineKey(machine),
        update: [
          { kind: "increment", path: "members_version", by: 1, from: 0 },
          { kind: "increment", path: "version", by: 1 },
        ],
        // 外れるのは、読んだ後に登録を解除したマシンだけ
        condition: cond.and(cond.exists("pk"), cond.ne("state", "deleted")),
        onConflict: "fail",
      }),
    ),
  );
  return raised.filter(({ status }) => status === "rejected").length;
}

/**
 * 操作の表のうちメンバーの一覧を変える操作に、確定の後に一覧の版を上げる続きを足す。どの失敗も操作の結果を変えない。
 * 上げられなかった分は、nd ランタイムの確かめ直しが直す
 */
export function withMembersVersioned(handlers: Readonly<Record<string, Handler>>, log?: Logger): Readonly<Record<string, Handler>> {
  const attempt = async <T>(fallback: T, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      log?.error("チームのメンバーの一覧の版を上げられない", { error: error instanceof Error ? error.name : "unknown" });
      return fallback;
    }
  };
  const wrapped = Object.entries(MEMBER_CHANGES).flatMap(([name, affectedOf]) => {
    const handler = handlers[name];
    if (handler === undefined) return [];
    const versioned: Handler = async (item, ctx) => {
      const out = await handler(item, ctx);
      if (!out.result.ok || out.writes.length === 0) return out;
      const affected = await attempt<Affected>({ teamIds: [] }, () => affectedOf(item as Readonly<Record<string, unknown>>, ctx, out));
      if (affected.teamIds.length === 0) return out;
      const afterCommit = async (): Promise<void> => {
        const failed = await attempt(0, () => raiseVersions(ctx.db, affected));
        if (failed > 0) log?.error("チームのメンバーの一覧の版を上げられないマシンがある", { failed });
        await out.afterCommit?.();
      };
      return { ...out, afterCommit };
    };
    return [[name, versioned] as const];
  });
  return { ...handlers, ...Object.fromEntries(wrapped) };
}
