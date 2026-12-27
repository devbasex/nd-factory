import type { Handler } from "@nd-factory/core/dispatch";
import { ownerMachine } from "../local/inputs.ts";
import { machineSecretNames } from "../local/session-secrets.ts";
import { whenFlagOn } from "../saas/index.ts";
import type { MachineDeps } from "./index.ts";
import { stateOf } from "./limits.ts";
import { retireMachine } from "./registry.ts";
import type { RemovalKind } from "./rows.ts";

// 無くした・壊れた PC を、サーバーの側だけで切り離す操作（#2814。docs/nd-factory/pc-stop.md の「無くした・壊れた PC」）。
// 登録の解除は machines.delete と同じ処理で行う。待っている承認の依頼は、解除したマシンの消去（定期の処理）が取り消す

/** 切り離す。つながっている PC は、PC の中の変更を残してから切り離すので、ここでは受けない */
export function machineDetachesCreateHandler(deps: MachineDeps): Handler {
  return whenFlagOn(deps.flags ?? { isOn: async () => false }, "machine_detach", async (raw, ctx) => {
    const { machine_id, removal_kind } = raw as { readonly machine_id: string; readonly removal_kind: RemovalKind };
    const machine = await ownerMachine(ctx, machine_id);
    if (machine === null) return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
    if (stateOf(machine, ctx.clock.epochMs()) !== "offline") return { result: { ok: false, status: 409, reason: "state_mismatch" }, writes: [] };
    // 解除した後はセッションの行を消すので、名前は先に読む
    const secret_names = await machineSecretNames(ctx.db, machine);
    return { result: { ok: true, item: { machine_id: machine.machine_id, secret_names } }, writes: await retireMachine(deps, ctx, machine, removal_kind) };
  });
}
