import { hostname } from "node:os";
import { type DetachChangesUpdateRequest, detachChangesUpdateResponse } from "@nd-factory/contracts/machine-endpoint";
import { exportRootOf, spawnRemoval } from "../../detach.ts";
import { createFrontDetach } from "../../detach-front.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { Step } from "../link.ts";

/** フロントからの切り離し（docs/nd-factory/detail/pc-stops.md の「フロントからの切り離し」）。進みを 1 本ずつ送り、残し終えたら、残りを消すプロセスを起こして `run` を終える */
export function createArea({ base: { deps, dir, io, log, machineId, now, waker }, link, stops }: RunContext): RunArea {
  type Sent = "recorded" | "refused" | null;
  let pending: { readonly body: DetachChangesUpdateRequest; readonly done: (result: Sent) => void } | null = null;
  let isSettled = false;
  const front = createFrontDetach({
    dir,
    machineId,
    docker: stops.docker,
    now,
    pcName: hostname(),
    exportRoot: exportRootOf(io.home),
    stop: stops.rest,
    send: async (body) =>
      await new Promise<Sent>((done) => {
        pending = { body, done };
        waker.wake();
      }),
    onSettled: () => {
      isSettled = true;
      waker.wake();
    },
    log,
  });

  const doDetachChanges = async (): Promise<Step> => {
    if (isSettled) {
      link.stopReason = "detached";
      (deps.startRemoval ?? spawnRemoval)(io);
      return { exit: 0 };
    }
    const item = pending;
    if (item === null) return {};
    const settle = (result: Sent): void => {
      pending = null;
      item.done(result);
    };
    const { data, failed } = await link.exchange("detach_changes", "detach_changes/update", item.body, detachChangesUpdateResponse, [], () => settle(null));
    // 届かなかったものは、待ってから同じものを送り直す
    if (data !== null) settle(data.result);
    return await link.finish(failed);
  };
  return {
    steps: { detach_changes: doDetachChanges },
    dueWhilePaused: () => ({ detachChangesDue: isSettled || pending !== null }),
    busy: () => front.busy(),
    heard: (response) => {
      if (response.detach_wanted !== undefined) front.accept(response.detach_wanted);
    },
  };
}
