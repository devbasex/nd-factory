import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow, MachineStopOrder } from "@nd-factory/contracts/rows/local";

// PC を休ませる・戻す指示の受け渡し（#1769。docs/nd-factory/pc-stop.md）。サーバーはマシンの行に指示（stop_wanted）と、PC から届いた印の写し（stop）を持つだけで、
// 止める・戻すのは PC の nd ランタイムが行う。正本は PC の印である。指示を作る操作はまだ無い（#1923）

type Stops = Pick<MachineRow, "stop" | "stop_wanted">;

/** 休ませているか、休ませる操作を PC がまだ受けていないか。真の間は、始める操作を断る（pc-stop.md の「自動では動き出さない」） */
export const isResting = ({ stop, stop_wanted }: Stops): boolean => stop_wanted?.order.kind === "rest" || (stop !== undefined && stop.mark.phase !== "starting");

/** ハートビートが届けた写しと受けた指示を、マシンの行に当てる列。印の無いハートビートは、休ませていないこと */
export function stopColumns(row: Stops, request: Pick<HeartbeatRequest, "stop" | "stop_progress" | "stop_taken">, nowIso: string): { readonly set: Record<string, unknown>; readonly remove: readonly string[] } {
  const taken = row.stop_wanted !== undefined && row.stop_wanted.order.order_id === request.stop_taken;
  return {
    set: request.stop === undefined ? {} : { stop: { mark: request.stop, progress: request.stop_progress ?? null, received_at: nowIso } },
    remove: [...(request.stop === undefined && row.stop !== undefined ? ["stop"] : []), ...(taken ? ["stop_wanted"] : [])],
  };
}

/** ハートビートの応答で渡す指示。PC がもう受けていれば無い */
export const stopOrderFor = ({ stop_wanted }: Stops, taken: string | undefined): MachineStopOrder | null => (stop_wanted === undefined || stop_wanted.order.order_id === taken ? null : stop_wanted.order);
