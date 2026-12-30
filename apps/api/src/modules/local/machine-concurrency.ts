import type { Handler } from "@nd-factory/core/dispatch";
import { machineWrite } from "../machines/machine-form.ts";
import { ownerMachine } from "./inputs.ts";

// 同時実行の上限（#628。runner.md の「同時実行の上限」）を変える操作。マシンの持ち主本人のログインとミッションの証明だけ（委任は操作の印 human_only で認可が断つ）。
// 値は行に残すだけで、nd ランタイムが次のハートビートの応答で受けて割り振る。動いているものは止めない。
// マシン全体を null にすると項目を消し、メモリから決める既定に戻す

type Item = { readonly machine_id: string; readonly container: number; readonly machine: number | null };

export const machineConcurrencyUpdateHandler: Handler = async (raw, ctx) => {
  const item = raw as Item;
  const machine = await ownerMachine(ctx, item.machine_id);
  if (machine === null) return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
  return {
    result: { ok: true, item: { machine_id: machine.machine_id, container_concurrency: item.container, machine_concurrency: item.machine } },
    writes: machineWrite(machine, [
      { kind: "set", path: "container_concurrency", value: item.container },
      item.machine === null ? { kind: "remove", path: "machine_concurrency" } : { kind: "set", path: "machine_concurrency", value: item.machine },
    ]),
  };
};
