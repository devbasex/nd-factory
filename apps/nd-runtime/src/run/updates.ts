import { EXIT_RESTART, type RuntimeUpdater } from "../runtime-update.ts";
import type { RunArea } from "./area.ts";
import type { Link, Step } from "./link.ts";

/** nd ランタイムの更新。`due` は、起動のときに受け取りが要ると分かっているか */
export function createUpdates(link: Link, updater: RuntimeUpdater, due: boolean) {
  const { afterOk, handleFailure } = link;
  let runtimeUpdateDue = due;
  /** 新しい版を受け取り、入れるなら入れ替えて起き直す */
  const doRuntimeUpdate = async (): Promise<Step> => {
    link.lastRequestKind = "runtime_update";
    runtimeUpdateDue = false;
    const step = await updater.step();
    // 途中で段階を知らせているので、次の要求は最後の知らせから間を空ける
    link.mark("runtime_update");
    if (step.kind === "failed") {
      // 拒まれた要求は繰り返さない（次のハートビートの応答で、また知らされる）
      runtimeUpdateDue = step.failure.kind !== "rejected";
      return handleFailure(step.failure);
    }
    if (step.kind === "restart") {
      link.stopReason = "updated";
      return { exit: EXIT_RESTART };
    }
    await afterOk();
    return {};
  };
  return {
    /** 送るものがあるか。一時停止の間も送る */
    due: (): boolean => runtimeUpdateDue || updater.due(),
    area: {
      steps: { runtime_update: doRuntimeUpdate },
      heard: (response) => {
        if (response.has_runtime_update === true) runtimeUpdateDue = true;
      },
      woken: (type) => {
        if (type === "update") runtimeUpdateDue = true;
      },
    } satisfies RunArea as RunArea,
  };
}
