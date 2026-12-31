import { collectorFound } from "@nd-factory/contracts/runtime-channel/session-containers";
import { COLLECTOR_IMAGE } from "../session-image.ts";
import { exitCodeOf, FORMER_COLLECTOR_IMAGE } from "../session-containers.ts";
import type { InstructionDeps, ManagerDeps, SessionHost, SessionOperations } from "./host.ts";

// 会話ログの収集コンテナ（docs/operations/nd-runtime-setup.md）

/** セッションを始める前の、収集コンテナの用意 */
export function createCollectorSetup(deps: InstructionDeps, { ask, operate, mustOperate, findImage }: SessionOperations) {
  /** 収集コンテナを用意する。nd ランタイムが作った収集コンテナが、取った最新と違うイメージなら作り直す（収集は、置いた配布物が消えても置き直す） */
  const ensureCollector = async (): Promise<void> => {
    if (deps.collectorReplaced?.() === true) return;
    const pulled = await operate({ name: "collector_image_pull" });
    if (pulled.code !== 0) deps.onProblem("collector_image_not_pulled", exitCodeOf(pulled));
    // 取れなければ、手元にあるもので続ける
    const latest = await findImage("collector");
    const found = await ask(collectorFound, { name: "collector_find" });
    if (found !== null) {
      const outdated = latest !== null && found.image_id !== latest.id && found.own_image;
      if (!outdated) {
        if (!found.running) await mustOperate("container_failed", { name: "collector_start" });
        return;
      }
      await mustOperate("container_failed", { name: "collector_remove" });
    }
    await mustOperate("container_failed", { name: "collector_create" });
  };

  return { ensureCollector };
}
export type CollectorSetup = ReturnType<typeof createCollectorSetup>;

/** 収集コンテナの見張りと片付け */
export function createCollector(deps: ManagerDeps, { run }: SessionHost, { ensureCollector }: CollectorSetup) {
  /** 収集コンテナを消す。利用者が別のイメージで作ったものは残す */
  const removeCollector = async (): Promise<void> => {
    const state = await run(["container", "inspect", "--format", "{{.Config.Image}}", deps.collectorName]);
    const from = state.stdout.trim();
    if (state.code !== 0 || (from !== COLLECTOR_IMAGE && from !== FORMER_COLLECTOR_IMAGE)) return;
    const removed = await run(["rm", "--force", deps.collectorName]);
    if (removed.code !== 0) deps.onProblem("collector_not_removed", exitCodeOf(removed));
  };

  const keepCollector = async (): Promise<void> => {
    const { collectorName: name } = deps;
    const state = await run(["container", "inspect", "--format", "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}", name]);
    const [running, policy] = state.stdout.trim().split(" ");
    // 無い・読めない答えでは何もしない（最初のセッションが作る）
    if (state.code !== 0 || (running !== "true" && running !== "false")) return;
    // 前の版が付けた `unless-stopped` を外す。予備タンクを確かめる前に、Docker と一緒に起きないようにする
    if (policy !== undefined && policy !== "" && policy !== "no") {
      const updated = await run(["update", "--restart", "no", name]);
      if (updated.code !== 0) deps.onProblem("collector_restart_not_updated", exitCodeOf(updated));
    }
    // 利用者が PC を休ませている間は起こさない（pc-stop.md の「自動では動き出さない」）
    if (running === "true" || (await deps.machineStopped?.()) === true) return;
    const started = await run(["start", name]);
    if (started.code !== 0) deps.onProblem("collector_not_started", exitCodeOf(started));
  };

  return {
    keepCollector: async (): Promise<void> => {
      await keepCollector().catch(() => undefined);
    },
    restoreCollector: async (): Promise<void> => {
      await ensureCollector().catch((error: unknown) => deps.onProblem("collector_not_restored", exitCodeOf(error)));
    },
    removeCollector: async (): Promise<void> => {
      await removeCollector().catch(() => undefined);
    },
  };
}
