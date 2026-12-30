import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { machineWrite } from "../machines/machine-form.ts";
import { teamEnabled } from "../machines/rows.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { stopTeamContainers } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownerMachine } from "./inputs.ts";
import { closeLinks } from "./relay-links.ts";

// 使用するチーム（#620）を 1 つずつ変える操作。マシンの持ち主本人のログインとミッションの証明だけ（委任は操作の印 human_only で認可が断つ）。
// 一覧を丸ごと受けず 1 つずつ変えるので、古いフロントで押しても、ほかのチームの設定を戻さない

type Item = { readonly machine_id: string; readonly team_id: string; readonly use: "on" | "off_keep" | "off_stop" };

export const machineTeamsUpdateHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const item = raw as Item;
  const machine = await ownerMachine(ctx, item.machine_id);
  // 初めて選ぶときは、所属するすべてのチームから始める。席を失ったチームは、ここで一覧からも落とす
  const seated = machine === null ? [] : (await createSeatsOf(ctx.db)(machine.user_id as Id<"usr">)).map((s) => s.teamId as string);
  if (machine === null || !seated.includes(item.team_id)) return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
  const enabled = seated.filter((id) => (id === item.team_id ? item.use === "on" : teamEnabled(machine, id)));
  return {
    result: { ok: true, item: { machine_id: machine.machine_id, enabled_team_ids: enabled } },
    writes: [
      ...machineWrite(machine, [{ kind: "set", path: "enabled_team_ids", value: enabled }]),
      ...(item.use === "off_stop" ? await stopTeamContainers(ctx, machine.machine_id, item.team_id) : []),
    ],
    // 使用するチームから外したら、そのチームのセッションのエディターと手元の Chrome への接続を切る（session-editor.md の「切るとき」）
    ...(item.use === "on"
      ? {}
      : {
          afterCommit: async () => {
            await closeLinks({ access: deps.editors, db: ctx.db, nowMs: ctx.clock.epochMs(), log: deps.log }, machine.machine_id, (opener) => opener.team_id === item.team_id, "team");
          },
        }),
  };
};
