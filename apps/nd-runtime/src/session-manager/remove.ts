import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { hasUnsavedWork, type UnsavedWork } from "@nd-factory/contracts/rows/local";
import { isUp, sessionNames } from "../session-containers.ts";
import { type ManagerDeps, script, type SessionHost } from "./host.ts";
import type { Step } from "./queue.ts";
import type { SessionImages } from "./images.ts";
import type { Pauses } from "./pause.ts";
import { type Stops, UNCOUNTED } from "./stop.ts";

// セッションを削除する。保存していない作業が、人の確かめたものと違えば消さない

const sameUnsaved = (a: UnsavedWork, b: UnsavedWork | null): boolean => b !== null && a.changes === b.changes && a.commits === b.commits && a.stashes === b.stashes && a.unknown === b.unknown;

/** 削除の手順 */
export function createRemoval(deps: ManagerDeps, { operate, mustOperate, inspect, inspectContainer }: SessionHost, { ensureImage }: SessionImages, { halt, countUnsaved }: Stops, { thaw }: Pauses) {
  const { machineId } = deps;

  const remove = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("delete");
    // 一時停止中なら先に戻す。戻せなければ、何も消さず、一時停止のまま残す
    await thaw(i.session_id);
    const ident = { session_id: i.session_id, generation: i.generation };
    const names = sessionNames(i.session_id, machineId);
    const container = await inspectContainer(names.container, i.session_id);
    const sidecar = await inspectContainer(names.sidecar, i.session_id);
    const work = await inspect("volume", names.work, i.session_id);
    const images = await inspect("volume", names.images, i.session_id);
    const exchange = await inspect("volume", names.exchange, i.session_id);
    const running = isUp(container);
    // 動いているセッションは、下で断れば動き続ける。クラウドの証明の入れ替えは、断らないと決めて止めるとき（halt）にやめる
    if (!running || work === null) deps.forgetCloudTokens(i.session_id);
    if (work !== null) {
      // 数える一時のコンテナは、コンテナが無ければ共通のイメージで動く。用意できなければ数えられない
      const countable = container !== null || (await ensureImage().then(() => true, () => false));
      const check = async (alive: boolean): Promise<SessionReport | null> => {
        const unsaved = countable ? await countUnsaved(i.session_id) : UNCOUNTED;
        return !hasUnsavedWork(unsaved) || sameUnsaved(unsaved, i.confirmed) ? null : { ...ident, kind: "unsaved", state: alive ? "running" : "stopped", unsaved };
      };
      const refused = await check(running);
      if (refused !== null) return refused;
      if (running) {
        // 数えてから止まるまでの間にも、作業は進む。止めた後にもう一度数える
        await halt(i, step);
        step("delete");
        const changed = await check(false);
        if (changed !== null) return changed;
      }
    }
    const { session_id } = i;
    if (sidecar !== null) await mustOperate("delete_failed", { name: "session_part_remove", session_id, part: "sidecar" });
    // 相談の会話は、サーバーからも消える。残りを送り直さないよう、受け渡しの場所を先に消す。止めたコンテナのイメージで動くので、コンテナより前に消す
    if (i.consultation !== undefined) {
      if (container === null) await ensureImage();
      await script(await operate({ name: "one_off_run", task: { kind: "forget_relay", session_id } }), "delete_failed");
    }
    if (container !== null) await mustOperate("delete_failed", { name: "session_part_remove", session_id, part: "session" });
    if (images !== null) await mustOperate("delete_failed", { name: "session_volume_remove", session_id, volume: "images" });
    if (exchange !== null) await mustOperate("delete_failed", { name: "session_volume_remove", session_id, volume: "exchange" });
    if (work !== null) await mustOperate("delete_failed", { name: "session_volume_remove", session_id, volume: "work" });
    await deps.carryIn?.forget(i.session_id);
    await deps.forgetLeft?.(i.session_id);
    return { ...ident, kind: "deleted" };
  };

  return { remove };
}
export type Removal = ReturnType<typeof createRemoval>;
