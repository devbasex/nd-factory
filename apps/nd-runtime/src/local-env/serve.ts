import type { CommandRunner } from "../command.ts";
import type { Book } from "./book.ts";
import { gateContainer, LocalEnvFailure, localEnvNetwork, removeContainers } from "./containers.ts";
import { readGateKey } from "./gate.ts";
import { readContainers } from "./lifetime.ts";
import { gatePorts } from "./port.ts";
import { type LocalEnvDeps, replaceGate } from "./start.ts";
import { addServe, dropServe, planServe, type ServeRefusal } from "./tailscale.ts";

// 検証環境ごとの `serve`（docs/nd-factory/local-environment-routes.md の「Tailscale の決まり」）。
// 張る前に覚え書きへ書くので、途中で nd ランタイムが終わっても、次に起きたときに外せる

export type ServeKeeper = ReturnType<typeof createServeKeeper>;
export function createServeKeeper(deps: LocalEnvDeps, tailscale: CommandRunner, { records, patch }: Book) {
  const { docker, now } = deps;
  /** 外す。外せなければ覚え書きに残し、次に様子を見るときにもう一度外す */
  const release = async (name: string): Promise<void> => {
    const serve = records.get(name)?.serve ?? null;
    if (serve !== null) await patch(name, { serve: (await dropServe(tailscale, serve)) ? null : { ...serve, phase: "removing" } });
  };
  return {
    release,
    /** 外す。外せなければ投げる */
    mustRelease: async (name: string): Promise<void> => {
      await release(name);
      if ((records.get(name)?.serve ?? null) !== null) throw new LocalEnvFailure("serve_left", []);
    },
    /** 動いている検証環境に張り終えたもののほかは、残っていれば外す */
    tidy: async (name: string): Promise<void> => {
      const record = records.get(name);
      if (record?.phase !== "running" || record.serve?.phase !== "on") await release(name);
    },
    /** 動いている検証環境に張る。張れたか、もう張ってあれば null。張れなければ、その理由 */
    start: async (name: string): Promise<ServeRefusal | null> => {
      const record = records.get(name);
      if (record?.phase !== "running") return "failed";
      if (record.serve?.phase === "on") return null;
      const port = (await gatePorts(docker)).get(localEnvNetwork(name));
      const key = await readGateKey(docker, name);
      // 外し残しがある間は、張り直さない
      if (record.serve !== null || port === undefined || key === null) return "failed";
      const plan = await planServe(tailscale, port);
      if (typeof plan === "string") {
        await patch(name, { tailnet_unavailable: plan === "not_installed" || plan === "not_logged_in" ? plan : null });
        return plan;
      }
      await patch(name, { serve: { ...plan, phase: "adding" }, tailnet_unavailable: null, used_at: now() });
      if (!(await addServe(tailscale, plan))) {
        await release(name);
        return "failed";
      }
      try {
        // 受付が `ts.net` の名前を受けるのは、張れた後だけにする。合言葉は替えないので、開いているアプリはそのまま使える
        await replaceGate(deps, { env: name, definition: record.definition, key, tailnetHost: plan.host });
      } catch (error) {
        await removeContainers(docker, name).catch(() => undefined);
        await patch(name, { phase: "failed" });
        await release(name);
        throw error;
      }
      const gate = (await readContainers(docker, name)).get(gateContainer(name));
      await patch(name, { serve: { ...plan, phase: "on" }, gate_started_at: gate?.startedAt ?? null });
      return null;
    },
  };
}
