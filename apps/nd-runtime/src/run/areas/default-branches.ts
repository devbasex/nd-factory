import { createDefaultBranchReader } from "../../default-branches.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

/** 最初の 1 件の案内を開いた会話がある間、既定のブランチの承認の範囲を読んで、ハートビートで返す（#4014） */
export function createArea({ base: { signal, status, waker }, sessions }: RunContext): RunArea {
  const reader = createDefaultBranchReader({ jobs: sessions.jobs, onChanged: () => waker.wake(), signal });
  return {
    poll: (at) => {
      if (!status.paused) reader.poll(at);
    },
    // 変わっていない値は、次の間隔のハートビートに載せる
    unreported: () => !status.paused && reader.hasChanges(),
    heartbeat: () => {
      const reads = status.paused ? [] : reader.results();
      return reads.length === 0 ? {} : { default_branch_reads: reads };
    },
    reported: (body) => reader.sent(body.default_branch_reads ?? []),
    heard: (response) => reader.accept(response.default_branches_wanted ?? []),
    clockBack: reader.clockBack,
  };
}
