import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { failureNameOf, type RuntimeLog } from "./logs.ts";

// API と MCP から頼まれた測定（docs/nd-factory/detail/machine-status.md の「1 回分を読む」）。頼みはハートビートの応答で受け、
// パネルと同じ測定の結果を、次のハートビートで返す

type StatusResult = NonNullable<HeartbeatRequest["machine_status_result"]>;

type MachineStatusReads = {
  /** 頼まれた受付の ID。結果をサーバーが受けるまで、毎回届く */
  accept(readIds: readonly string[]): void;
  /** まだ受けられていない結果 */
  result(): StatusResult | null;
  /** サーバーが結果を受けた */
  sent(result: StatusResult): void;
};

export function createMachineStatusReads({ measure, log, onDone }: { readonly measure: () => Promise<MachineStatus>; readonly log: RuntimeLog; readonly onDone: () => void }): MachineStatusReads {
  let isMeasuring = false;
  let held: StatusResult | null = null;

  const answer = async (read_ids: string[]): Promise<void> => {
    try {
      held = { read_ids, status: await measure() };
      onDone();
    } catch (error) {
      // 頼みは次のハートビートでまた届くので、そのときに測り直す
      log("machine_status_unmeasured", { part: "all", reason: failureNameOf(error) });
    } finally {
      isMeasuring = false;
    }
  };

  return {
    accept: (readIds) => {
      // 測る間と結果を返すまでに来た新しい頼みは、次のハートビートでまた届く
      if (readIds.length === 0 || isMeasuring || held !== null) return;
      isMeasuring = true;
      void answer([...readIds]);
    },
    result: () => held,
    sent: (result) => {
      if (held !== null && held.read_ids[0] === result.read_ids[0]) held = null;
    },
  };
}
