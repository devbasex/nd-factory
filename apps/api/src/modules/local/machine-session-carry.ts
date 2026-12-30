import type { Handler } from "@nd-factory/core/dispatch";
import { machineWrite } from "../machines/machine-form.ts";
import { whenFlagOn } from "../saas/index.ts";
import type { LocalDeps } from "./index.ts";
import { ownerMachine } from "./inputs.ts";
import { discardMachineCarries } from "./session-carries.ts";

// 停止したときの再開用のコピーを、この PC で作るか（docs/nd-factory/session-move.md の「コピーを作る時」）を変える操作。マシンの持ち主本人のログインとミッションの証明だけ。
// 切ると、この PC が作ったコピーの行を同じトランザクションで消し、確定した後に置き場の中身を消す。
// PC の要求はどれもマシンの行の版を進めるので、並んで置き終えたコピーがあれば、この操作が読み直して消す

export function machineSessionCarryUpdateHandler(deps: LocalDeps): Handler {
  return whenFlagOn(deps.flags ?? { isOn: async () => false }, "session_move", async (raw, ctx) => {
    const { machine_id, enabled } = raw as { readonly machine_id: string; readonly enabled: boolean };
    const machine = await ownerMachine(ctx, machine_id);
    if (machine === null) return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
    const discarded = enabled ? null : await discardMachineCarries(deps.carries, ctx.db, machine.machine_id);
    return {
      result: { ok: true, item: { machine_id: machine.machine_id, enabled } },
      writes: [...machineWrite(machine, [{ kind: "set", path: "session_carry", value: enabled }]), ...(discarded?.writes ?? [])],
      ...(discarded === null ? {} : { afterCommit: discarded.remove }),
    };
  });
}
