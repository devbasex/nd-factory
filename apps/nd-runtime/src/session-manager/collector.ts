import { RELAY_ROOT } from "../collect.ts";
import { COLLECTOR_IMAGE } from "../session-image.ts";
import { exitCodeOf, FORMER_COLLECTOR_IMAGE, LONG_MS, RELAY_VOLUME, SessionFailure, textOf, volume } from "../session-containers.ts";
import { type ManagerDeps, missing, type SessionHost } from "./host.ts";

// 会話ログの収集コンテナ（docs/operations/nd-runtime-setup.md）

/** 収集コンテナ */
export function createCollector(deps: ManagerDeps, { run, must, launch, pullLatest }: SessionHost) {


  /** 収集コンテナを用意する。nd ランタイムが作った収集コンテナが、取った最新と違うイメージなら作り直す（収集は、置いた配布物が消えても置き直す） */
  const ensureCollector = async (): Promise<void> => {
    if (deps.collectorReplaced?.() === true) return;
    const { collectorName: name } = deps;
    const latest = await pullLatest(COLLECTOR_IMAGE, "collector_image_not_pulled");
    const state = await run(["container", "inspect", "--format", "{{.State.Running}} {{.Image}} {{.Config.Image}}", name]);
    if (state.code === 0) {
      const [running, image, from] = state.stdout.trim().split(" ");
      const outdated = latest !== null && image !== undefined && image !== latest && (from === COLLECTOR_IMAGE || from === FORMER_COLLECTOR_IMAGE);
      if (!outdated) {
        if (running !== "true") await must("container_failed", ["start", name]);
        return;
      }
      await must("container_failed", ["rm", "--force", name]);
    } else if (!missing(state)) throw new SessionFailure("docker_unavailable", textOf(state));
    const made = await launch(["run", "--detach", "--name", name, "--restart", "no", "--network", "none", ...volume(RELAY_VOLUME, RELAY_ROOT), COLLECTOR_IMAGE, "sh", "-c", `chmod 1777 ${RELAY_ROOT} && mkdir -p /opt/nd-runtime && exec sleep infinity`], LONG_MS);
    if (made.code !== 0) throw new SessionFailure("container_failed", textOf(made));
  };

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
    ensureCollector,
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
export type Collector = ReturnType<typeof createCollector>;
