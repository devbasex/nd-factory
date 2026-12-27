import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { hasUnsavedWork, type UnsavedWork } from "@nd-factory/contracts/rows/local";
import { RELAY_ROOT } from "../collect.ts";
import { RELAY_VOLUME, sessionNames, volume } from "../session-containers.ts";
import { type ManagerDeps, script, type SessionHost } from "./host.ts";
import type { Step } from "./queue.ts";
import type { SessionImages } from "./images.ts";
import type { Stops } from "./stop.ts";

// セッションを削除する。保存していない作業が、人の確かめたものと違えば消さない

const sameUnsaved = (a: UnsavedWork, b: UnsavedWork | null): boolean => b !== null && a.changes === b.changes && a.commits === b.commits && a.stashes === b.stashes && a.unknown === b.unknown;

/** 削除の手順 */
export function createRemoval(deps: ManagerDeps, { must, launch, inspect, inspectContainer, oneOff }: SessionHost, { ensureImage }: SessionImages, { halt, countUnsaved }: Stops) {
  const { machineId } = deps;

  const remove = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("delete");
    deps.forgetCloudTokens(i.session_id);
    const ident = { session_id: i.session_id, generation: i.generation };
    const names = sessionNames(i.session_id, machineId);
    const container = await inspectContainer(names.container, i.session_id);
    const sidecar = await inspectContainer(names.sidecar, i.session_id);
    const work = await inspect("volume", names.work, i.session_id);
    const images = await inspect("volume", names.images, i.session_id);
    const exchange = await inspect("volume", names.exchange, i.session_id);
    if (work !== null) {
      const tag = container?.image ?? (await ensureImage().catch(() => null));
      const check = async (running: boolean): Promise<SessionReport | null> => {
        const unsaved = await countUnsaved(names.work, tag);
        return !hasUnsavedWork(unsaved) || sameUnsaved(unsaved, i.confirmed) ? null : { ...ident, kind: "unsaved", state: running ? "running" : "stopped", unsaved };
      };
      const refused = await check(container?.running === true);
      if (refused !== null) return refused;
      if (container?.running === true) {
        // 数えてから止まるまでの間にも、作業は進む。止めた後にもう一度数える
        await halt(i, step);
        step("delete");
        const changed = await check(false);
        if (changed !== null) return changed;
      }
    }
    if (sidecar !== null) await must("delete_failed", ["rm", "--force", names.sidecar]);
    if (container !== null) await must("delete_failed", ["rm", "--force", names.container]);
    if (images !== null) await must("delete_failed", ["volume", "rm", names.images]);
    if (exchange !== null) await must("delete_failed", ["volume", "rm", names.exchange]);
    // 相談の会話は、サーバーからも消える。残りを送り直さないよう、受け渡しの場所を先に消す
    if (i.consultation !== undefined) await script(await launch(oneOff(container?.image ?? (await ensureImage()), ["--user", "0", "--network", "none", ...volume(RELAY_VOLUME, RELAY_ROOT)], ["forget", i.session_id])), "delete_failed");
    if (work !== null) await must("delete_failed", ["volume", "rm", names.work]);
    await deps.carryIn?.forget(i.session_id);
    await deps.forgetLeft?.(i.session_id);
    return { ...ident, kind: "deleted" };
  };

  return { remove };
}
export type Removal = ReturnType<typeof createRemoval>;
