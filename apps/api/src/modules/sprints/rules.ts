import type { LaneHost } from "@nd-factory/contracts/rows/local";
import { type TeamRow, usageMonthCodec } from "@nd-factory/contracts/rows/teams";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { judgeTeamUsage, laneLimitOf } from "@nd-factory/core/usage-limit";
import type { Id } from "@nd-factory/core/ids";
import { load } from "../projects/rows.ts";
import { readTeam } from "../teams/teams.ts";

// 始める・続ける・割り当てるときの、チームとマシンの照らし

async function teamOf(db: Db, teamId: string): Promise<TeamRow> {
  const team = await readTeam(db, teamId as Id<"team">);
  if (team === null) throw new Error("チームの行が無い");
  return team.row;
}

// 始める・続けるときの使える量の理由。始められれば null。手元のマシンの額は月の使った額に入らない
export async function usageRefusal(db: Db, teamId: string, clock: Clock): Promise<string | null> {
  const team = await teamOf(db, teamId);
  const month = await load(db, usageMonthCodec, { pk: `TEAM#${teamId}`, sk: `USAGE#${clock.iso().slice(0, 7)}` }, "teams");
  const used = month === null ? { amount_minor: 0, currency: team.currency } : { amount_minor: month.row.used_amount_minor, currency: month.row.used_currency };
  const verdict = judgeTeamUsage({ moment: "start", place: "machine", inference: null, used, cap: team.monthly_cap ?? null, runningLanes: 0 }, team.plan);
  return verdict.allowed ? null : verdict.reason;
}

// 同時に動くレーンの数のチームの上限。上限なしなら null。判定は枠の書き込みの条件が行う
export async function teamLaneLimit(db: Db, teamId: string): Promise<number | null> {
  return laneLimitOf((await teamOf(db, teamId)).plan);
}

// マシンがリポジトリのレーンを流せない理由。流せれば null。まだ何も知らせていないマシンは NDF が使えるか分からないので流さない
export function hostRefusal(host: LaneHost | undefined, repositories: readonly string[]): "ndf_unusable" | "repo_not_allowed" | null {
  if (host === undefined || !host.ndf_usable || !host.tmux_usable) return "ndf_unusable";
  const allowed = new Set(host.repositories.map((r) => r.repository.toLowerCase()));
  return repositories.every((r) => allowed.has(r.toLowerCase())) ? null : "repo_not_allowed";
}
