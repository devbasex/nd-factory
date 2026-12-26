import { developerModeCodec, developerModeKey } from "@nd-factory/contracts/rows/saas";
import { checkIfVersion, cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { load, loadProject, projectPk } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import { readOwner } from "./owners.ts";

/**
 * その利用者が、そのプロジェクトで始めたセッションが開発者モードか（docs/nd-factory/local-browser.md の「開発者モード」）。違えば null。
 * 本人が SaaS オーナーで、そのプロジェクトに入れていて、今も見られるときだけ、確定のときも同じであることの照らしを返す（並んで切った・外れたら組み直す）。
 * SaaS オーナーを外れると、行も同じトランザクションで消えるので、照らしは行の版だけで足りる
 */
export async function developerModeChecks(db: Db, userId: Id<"usr">, projectId: string): Promise<readonly TransactItem[] | null> {
  const key = developerModeKey({ user_id: userId, project_id: projectId });
  const mode = await load(db, developerModeCodec, key, "saas");
  if (mode === null) return null;
  const [owner, project] = await Promise.all([readOwner(db, userId), loadProject(db, projectId)]);
  const teamId = project?.row.current_team_id as Id<"team"> | undefined;
  const seat = teamId === undefined ? null : await seatOf(db, teamId, userId);
  if (owner === null || teamId === undefined || seat === null) return null;
  return [
    checkIfVersion({ table: "saas", key, expect: { version: mode.stored.version, incarnation: mode.stored.incarnation }, onConflict: "rebuild" }),
    { table: "projects", op: "check", key: { pk: projectPk(projectId), sk: "PROJECT" }, condition: cond.eq("current_team_id", teamId), onConflict: "rebuild" },
    { table: "teams", op: "check", key: { pk: String(seat.raw["pk"]), sk: String(seat.raw["sk"]) }, condition: cond.exists("pk"), onConflict: "rebuild" },
  ];
}
