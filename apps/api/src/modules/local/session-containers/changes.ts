import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import type { MachineRow, SessionContainerRow, UnsavedWork } from "@nd-factory/contracts/rows/local";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { parseId } from "@nd-factory/core/ids";
import { ownMachine } from "../inputs.ts";
import { NOT_FOUND, readContainer } from "./rows.ts";

// 今ある行を変える操作に共通の、行の照合と形

// name は、名前の変更では新しい名前、キューの項目の操作では項目の名前
export type ChangeItem = { readonly materials?: readonly string[]; readonly confirmed?: UnsavedWork; readonly force?: true; readonly commit?: string; readonly secret_ids?: readonly string[]; readonly clouds?: readonly CloudName[]; readonly issue?: number; readonly updated_at?: string; readonly repo?: string; readonly name?: string; readonly reason?: string | null; readonly names?: readonly string[]; readonly to_machine_id?: string };

export type Change = (row: SessionContainerRow, ctx: HandlerContext, machine: MachineRow, item: ChangeItem) => HandlerOutput | Promise<HandlerOutput>;

// 今あるコンテナ 1 つへの指示。同じ指示の 2 回目は、何も書かずに今の状態を返す
export const changeHandler =
  (change: Change): Handler =>
  async (raw, ctx) => {
    const item = raw as ChangeItem & { readonly machine_id: string; readonly session_id: string };
    const machine = await ownMachine(ctx, item.machine_id);
    const sessionId = parseId("ses", item.session_id);
    const row = machine === null || sessionId === null ? null : await readContainer(ctx.db, machine.machine_id, sessionId);
    return machine === null || row === null ? NOT_FOUND : change(row, ctx, machine, item);
  };
