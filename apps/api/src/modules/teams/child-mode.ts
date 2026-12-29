import { guardianConsentCodec } from "@nd-factory/contracts/rows/teams";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { hasChildren } from "./children.ts";
import type { TeamModuleDeps } from "./index.ts";
import { failed } from "./rules.ts";
import { ownerSeatUnchanged, requireOwner, seatOf } from "./seats-of.ts";
import { humanId, readTeam, teamReplace } from "./teams.ts";

// チャイルドモードを許す・許すのをやめる（team_child_modes.update。docs/nd-factory/kids-mode.md の「チャイルドモードを許すチーム」）

type UpdateItem = { readonly team_id: Id<"team">; readonly version: number } & ({ readonly child_mode: true; readonly promise_version: number } | { readonly child_mode: false });

// 許すときは、見守る人の約束への同意を、チームの行と同じトランザクションで追記する
export const teamChildModesUpdateHandler =
  (deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as UpdateItem;
    const person = humanId(ctx);
    const owner = requireOwner(await seatOf(ctx.db, item.team_id, person));
    if (!owner.ok) return owner.refused;
    const team = await readTeam(ctx.db, item.team_id);
    if (team === null) return { result: failed(404, "not_found"), writes: [] };
    if (team.row.version !== item.version) return { result: failed(409, "version_mismatch"), writes: [] };
    // チームの行の後に読む。この間に子どもが足されるか戻されると、チームの version が進み、下の書き込みが外れる
    if (!item.child_mode && (await hasChildren(ctx.db, item.team_id))) return { result: failed(409, "team_has_children"), writes: [] };
    const { child_mode: _before, ...rest } = team.row;
    const writes: TransactItem[] = [teamReplace(team, item.child_mode ? { ...rest, child_mode: true } : rest), ownerSeatUnchanged(owner.seat)];
    if (item.child_mode) {
      const consent = rowToCreate(guardianConsentCodec, {
        consent_id: newIdempotencyKey(deps.clock),
        team_id: item.team_id,
        agreed_by: person,
        agreed_at: deps.clock.iso(),
        promise_version: item.promise_version,
      });
      writes.push(putIfAbsent({ table: "teams", item: consent, onConflict: "state_mismatch" }));
    }
    return { result: { ok: true, item: { team_id: item.team_id, version: team.row.version + 1, child_mode: item.child_mode } }, writes };
  };
