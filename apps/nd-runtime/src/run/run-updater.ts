import type { RuntimeContainer } from "../runtime-container.ts";
import { createRuntimeUpdater, type RuntimeUpdater } from "../runtime-update.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { Sessions } from "./sessions.ts";
import { createWaker } from "./waker.ts";

/** sessions・areas・saveSnapshot は後から作るので、関数で受けて、呼ばれたときに引く */
type RunUpdaterDeps = {
  readonly container: RuntimeContainer;
  readonly sessions: () => Sessions;
  readonly areas: () => readonly RunArea[];
  readonly saveSnapshot: () => Promise<void>;
};

/** nd ランタイムを新しい版に入れ替える部品を、`run` の領域につなぐ */
export function createRunUpdater({ ctx, deps, dir, io, log, now, signal, sleep }: RunBase, { container, sessions, areas, saveSnapshot }: RunUpdaterDeps): RuntimeUpdater {
  // ファイルの変化では切り上げず、止める合図だけで切り上げる待ち
  const updateWaker = createWaker(sleep);
  signal?.addEventListener("abort", () => updateWaker.wake(), { once: true });
  return createRuntimeUpdater({
    dir,
    io,
    ctx,
    busy: () => sessions().manager.busy() || areas().some((area) => area.busy?.() === true),
    now,
    // 版が足りず更新を待つ間は回が回らないので、待つたびに、動いている時刻を写しに残す
    sleep: async (ms) => {
      await saveSnapshot();
      await updateWaker.wait(ms);
    },
    signal,
    watch: deps.updateWatch,
    node: deps.node,
    container,
    log,
  });
}
