import { machineKey } from "@nd-factory/contracts/rows/local";
import { cond } from "@nd-factory/core/conditional-write";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { teamEnabled } from "../machines/rows.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { stopTeamContainers } from "./containers.ts";
import { ownMachine } from "./inputs.ts";

// 使用するチーム（#620）を 1 つずつ変える操作。マシンの持ち主本人のログインだけ（委任は操作の印 human_only で認可が断つ）。
// 一覧を丸ごと受けず 1 つずつ変えるので、古い画面で押しても、ほかのチームの設定を戻さない

type Item = { readonly machine_id: string; readonly team_id: string; readonly use: "on" | "off_keep" | "off_stop" };

export const machineTeamsUpdateHandler: Handler = async (raw, ctx) => {
  const item = raw as Item;
  const machine = await ownMachine(ctx, item.machine_id);
  // 初めて選ぶときは、所属するすべてのチームから始める。席を失ったチームは、ここで一覧からも落とす
  const seated = machine === null ? [] : (await createSeatsOf(ctx.db)(machine.user_id as Id<"usr">)).map((s) => s.teamId as string);
  if (machine === null || !seated.includes(item.team_id)) return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
  const enabled = seated.filter((id) => (id === item.team_id ? item.use === "on" : teamEnabled(machine, id)));
  return {
    result: { ok: true, item: { machine_id: machine.machine_id, enabled_team_ids: enabled } },
    writes: [
      {
        table: "local",
        op: "update",
        key: machineKey(machine),
        update: [
          { kind: "set", path: "enabled_team_ids", value: enabled },
          { kind: "increment", path: "version", by: 1 },
        ],
        // ハートビートと並んだら組み直す
        condition: cond.and(cond.eq("version", machine.version), cond.ne("state", "deleted")),
        onConflict: "rebuild",
      },
      ...(item.use === "off_stop" ? await stopTeamContainers(ctx, machine.machine_id, item.team_id) : []),
    ],
  };
};
