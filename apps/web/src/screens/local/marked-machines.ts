import { isMachineOnline } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import type { ChangeMarks } from "../shared/change-marks.ts";

type MachineRow = ListRow<"machines.list">;

/**
 * PC の行の最後に受けた時刻と、つながっているかを、変化の印に載る時刻で新しくする（docs/nd-factory/detail/web-reload.md の「時刻で変わるもの」）。
 * 印が進む間は一覧を読み直さないので、行の時刻のままでは、動いている PC を止まったと見せる
 */
export function withMarkedBeats(machines: readonly MachineRow[], marks: ChangeMarks): readonly MachineRow[] {
  return machines.map((machine) => {
    const beat = marks.markOf(machine.machine_id)?.last_heartbeat_at ?? null;
    if (beat === null || (machine.state !== "online" && machine.state !== "offline")) return machine;
    const last = machine.last_heartbeat_at === null || Date.parse(machine.last_heartbeat_at) < Date.parse(beat) ? beat : machine.last_heartbeat_at;
    return { ...machine, last_heartbeat_at: last, state: isMachineOnline(last, marks.serverNow()) ? "online" : "offline" };
  });
}
