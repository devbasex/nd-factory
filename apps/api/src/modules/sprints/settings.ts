import { type TeamRow, teamCodec } from "@nd-factory/contracts/rows/teams";
import { replaceRead } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { ownedTeam } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import { readTeam } from "../teams/teams.ts";
import type { SprintModuleDeps } from "./index.ts";

// execution_settings.get・execution_settings.update。選べるのは手元のマシンだけで、ホステッドは #372 が足す

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

export const executionSettingsGetHandler =
  (_deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const team = await readTeam(ctx.db, (raw as { team_id: Id<"team"> }).team_id);
    if (team === null) return refuse(404, "not_found");
    const { row } = team;
    return { result: { ok: true, item: { team_id: row.team_id, place: row.default_place, inference: row.default_inference, version: row.version } }, writes: [] };
  };

export const executionSettingsUpdateHandler =
  (_deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly team_id: Id<"team">; readonly place: TeamRow["default_place"]; readonly inference: TeamRow["default_inference"]; readonly version: number };
    const owned = await ownedTeam(ctx, item.team_id);
    if (!owned.ok) return owned.refused;
    const team = await readTeam(ctx.db, item.team_id);
    if (team === null) return refuse(404, "not_found");
    if (team.row.version !== item.version) return refuse(409, "version_mismatch");
    if (item.place !== "machine") return refuse(403, "place_not_allowed");
    const write = replaceRead({ table: "teams", codec: teamCodec, read: team, next: { ...team.row, default_place: item.place, default_inference: item.inference }, onConflict: "version_mismatch" });
    return { result: { ok: true, item: { team_id: item.team_id, version: team.row.version + 1 } }, writes: [write, owned.seatCheck] };
  };
