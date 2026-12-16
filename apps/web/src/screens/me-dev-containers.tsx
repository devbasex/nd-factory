import { useMemo } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R19 の「開発コンテナ」の項目（#792。machines.md の「開発コンテナの一覧」）。PC が自分のものと確かめたコンテナだけが届く。
// 外したコンテナがあることは分からないので、件数を出さず、PC で打つコマンドを案内する。会話の表示を始める操作は、まだ無い

type DevContainerList = ListRow<"dev_containers.list">;
type DevContainer = DevContainerList["items"][number];
type DevContainersRead = {
  // PC からまだ届いていなければ null、まだ読めていなければ undefined
  readonly value: DevContainerList | null | undefined;
  readonly kind: "loading" | "offline" | "error" | "ready";
  readonly reload: () => void;
};

const STATE_KEYS: Record<DevContainer["state"], MessageKey> = {
  not_installed: "settings.machines.devContainers.states.not_installed",
  shown: "settings.machines.devContainers.states.shown",
  node_missing: "settings.machines.devContainers.states.node_missing",
  read_only: "settings.machines.devContainers.states.read_only",
  stopped: "settings.machines.devContainers.states.stopped",
};

/** マシンの開発コンテナを読む。マシンがまだ無ければ読まない */
export function useDevContainers(client: RouteClient<"R19">, io: ScreenIo, machineId: string | null): DevContainersRead {
  const spec = useMemo(
    (): ReadSpec<"R19", DevContainerList | null> => ({
      // マシンが無い間は、画面の一覧と同じ読み出しで置き換える（中身は使わない）
      reads: machineId === null ? [{ op: "machines.list", item: {}, pages: "all" }] : [{ op: "dev_containers.list", item: { machine_id: machineId } }],
      offline: "unreadable",
      returnTo: routePath("R19"),
      select: (parts) => (machineId === null ? null : (rowsOf<DevContainerList>(parts["dev_containers.list"])[0] ?? null)),
    }),
    [machineId],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const ready = read.kind === "rows" || read.kind === "empty";
  return { value: ready ? read.value : undefined, kind: ready ? "ready" : read.kind === "loading" || read.kind === "offline" ? read.kind : "error", reload: read.reload };
}

/** 項目の行に出す値 */
export function DevContainersSummary({ value }: Pick<DevContainersRead, "value">) {
  const { t } = useI18n();
  if (value === undefined) return null;
  if (value === null) return <>{t("settings.machines.devContainers.notReported")}</>;
  if (value.items.length === 0) return <>{t("settings.machines.devContainers.none")}</>;
  const count = (state: DevContainer["state"]) => value.items.filter((c) => c.state === state).length;
  return <>{t("settings.machines.devContainers.summary", { shown: count("shown"), notInstalled: count("not_installed") })}</>;
}

export function DevContainersPanel({ value, kind, reload }: DevContainersRead) {
  const { t } = useI18n();
  if (kind === "loading") return <Loading />;
  if (kind === "offline") return <EmptyState kind="offlineNotCached" nextTo="/" />;
  if (kind === "error" || value === undefined) return <ErrorNotice code="unavailable" onRetry={reload} />;
  if (value === null) return <p className="nd-note">{t("settings.machines.devContainers.notReportedHelp")}</p>;
  return (
    <div className="nd-machine-item" data-part="dev-containers">
      <p>{t("settings.machines.devContainers.lead")}</p>
      {value.items.length === 0 ? (
        <p className="nd-note">{t("settings.machines.devContainers.none")}</p>
      ) : (
        <ul>
          {value.items.map((container) => (
            <li key={container.docker_container_id} data-dev-container={container.name} data-state={container.state}>
              <strong>{container.name}</strong>
              <br />
              <span className="nd-note">
                {container.source === null ? null : `${container.source.kind} ・ ${container.source.name} ・ `}
                {t(STATE_KEYS[container.state])}
              </span>
            </li>
          ))}
        </ul>
      )}
      <details>
        <summary>{t("settings.machines.devContainers.missing")}</summary>
        <p className="nd-note">{t("settings.machines.devContainers.missingHelp")}</p>
      </details>
    </div>
  );
}
