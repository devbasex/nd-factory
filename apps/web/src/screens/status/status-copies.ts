import { type MachineStatus, machineStatus } from "@nd-factory/contracts/machine-status";
import type { ScreenDevice } from "../../app/device-view.ts";

// 「ステータス」パネルの、最後に受け取った値の端末の写し（docs/nd-factory/detail/machine-status.md の「端末に残す最後の値」）。
// 所有PC ごとに 1 件だけを上書きする。暗号化と、サインアウトで消すのは、端末のデータの層が行う

const KIND = "machine-status";

/** @internal カード（#3838）がつなぐまで、テストだけが使う */
export const keepStatus = (device: ScreenDevice, machineId: string, status: MachineStatus): Promise<void> => device.remember(KIND, status, machineId);

/** 最後に受け取った値。無いか、今の形で読めなければ null。@internal カード（#3838）がつなぐまで、テストだけが使う */
export async function readKeptStatus(device: ScreenDevice, machineId: string): Promise<MachineStatus | null> {
  const found = await device.readSnapshot(KIND, machineId);
  return found.kind === "value" ? (machineStatus.safeParse(found.value).data ?? null) : null;
}

/** 登録を解除した所有PC の値を消す。registered は、全部のページを読み終えた所有PC の一覧の ID。ほかの端末で解除した分も消える。@internal カード（#3838）がつなぐまで、テストだけが使う */
export const forgetRemovedStatuses = (device: ScreenDevice, registered: readonly string[]): Promise<void> => device.forgetOthers(KIND, registered);
