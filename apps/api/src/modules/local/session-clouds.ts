import { cloudName, type CloudName } from "@nd-factory/contracts/cloud-federation";
import type { SessionCli } from "@nd-factory/contracts/machine-endpoint";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";

// セッションに証明を出すクラウド（docs/nd-factory/detail/secrets.md の「渡し方」）。始める・再開するときに決めて、セッションの行の clouds に残す。
// 渡し方はシークレットと同じで、asked が無ければ、非公開のリポジトリの「いつも渡す」だけにする

type ChosenClouds = { readonly ok: true; readonly clouds: CloudName[] } | { readonly ok: false; readonly reason: "state_mismatch" };
type CloudDelivery = { readonly cloud: CloudName; readonly delivery: "always" | "ask" };

/** 設定のあるクラウドと、このリポジトリでの渡し方。公開リポジトリか、公開かどうかが分からなければ ask にする。設定のファイルに cloud_federation を書かない設置では空 */
export async function cloudDeliveries(project: Pick<ProjectRow, "cloud_federation">, isPrivate: () => Promise<boolean>): Promise<CloudDelivery[]> {
  const settings = project.cloud_federation ?? {};
  const configured = cloudName.options.flatMap((cloud) => {
    const delivery = settings[cloud]?.delivery;
    return delivery === undefined ? [] : [{ cloud, delivery }];
  });
  const always = configured.some(({ delivery }) => delivery === "always") && (await isPrivate());
  return configured.map(({ cloud, delivery }) => ({ cloud, delivery: always ? delivery : "ask" }));
}

/** 始める・再開するセッションに証明を出すクラウド。asked が無ければ「いつも渡す」だけ */
export async function chooseClouds(project: Pick<ProjectRow, "cloud_federation">, asked: readonly CloudName[] | undefined, isPrivate: () => Promise<boolean>): Promise<ChosenClouds> {
  if (asked?.length === 0) return { ok: true, clouds: [] };
  const offered = await cloudDeliveries(project, asked === undefined ? isPrivate : async () => false);
  // フロントが読んだ後に設定が消えた。読み直して選び直してもらう
  if (asked !== undefined) return asked.every((cloud) => offered.some((o) => o.cloud === cloud)) ? { ok: true, clouds: offered.flatMap(({ cloud }) => (asked.includes(cloud) ? [cloud] : [])) } : { ok: false, reason: "state_mismatch" };
  return { ok: true, clouds: offered.flatMap(({ cloud, delivery }) => (delivery === "always" ? [cloud] : [])) };
}

// 証明を使うのに要る CLI
const CLI_OF_CLOUD: Readonly<Record<CloudName, SessionCli>> = { aws: "aws", gcp: "gcloud" };

/** 証明を出すクラウドを使うのに要る CLI */
export const clisForClouds = (clouds: readonly CloudName[]): SessionCli[] => clouds.map((cloud) => CLI_OF_CLOUD[cloud]);
