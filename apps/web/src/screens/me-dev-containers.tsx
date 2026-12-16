import { useEffect, useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { DevContainerInputCommands } from "./shared/dev-container-input.tsx";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R19 の「開発コンテナ」の項目（#792。machines.md の「開発コンテナの一覧」）。PC が自分のものと確かめたコンテナだけが届く。
// 外したコンテナがあることは分からないので、件数を出さず、PC で打つコマンドを案内する。
// 画面からの送信と回答（#794）は、PC で許す。ここからは許せない。
// 会話の表示を始める・やめる（#793）は、押した後に PC が済ませるまで「準備しています」と出し、短い間隔で読み直す

type DevContainerList = ListRow<"dev_containers.list">;
type DevContainer = DevContainerList["items"][number];
type DevContainersRead = {
  // PC からまだ届いていなければ null、まだ読めていなければ undefined
  readonly value: DevContainerList | null | undefined;
  readonly kind: "loading" | "offline" | "error" | "ready";
  readonly reload: () => void;
};

// PC が済ませるのを待つ間の読み直しの間隔
const PENDING_RELOAD_MS = 3_000;
const UPDATE = "dev_containers.update";
const CONFIRM_KEYS: readonly MessageKey[] = [
  "settings.machines.devContainers.confirm.keep",
  "settings.machines.devContainers.confirm.history",
  "settings.machines.devContainers.confirm.stored",
  "settings.machines.devContainers.confirm.recreated",
];

const STATE_KEYS: Record<DevContainer["state"], MessageKey> = {
  not_installed: "settings.machines.devContainers.states.not_installed",
  shown: "settings.machines.devContainers.states.shown",
  install_failed: "settings.machines.devContainers.states.install_failed",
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

type PanelProps = DevContainersRead & {
  readonly machine: ListRow<"machines.list">;
  readonly client: RouteClient<"R19">;
  readonly io: ScreenIo;
  // このマシンの会話の数を、会話のコンテナの ID で数える
  readonly conversations: (containerId: string) => number;
};

export function DevContainersPanel({ machine, value, kind, reload, client, io, conversations }: PanelProps) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  // 会話を表示するかを聞いているコンテナ
  const [asking, setAsking] = useState<string | null>(null);
  const pending = value?.items.some((c) => Boolean(c.requested)) === true;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && io.online()) reload();
    }, PENDING_RELOAD_MS);
    return () => window.clearInterval(timer);
  }, [pending, reload, io]);
  if (kind === "loading") return <Loading />;
  if (kind === "offline") return <EmptyState kind="offlineNotCached" nextTo="/" />;
  if (kind === "error" || value === undefined) return <ErrorNotice code="unavailable" onRetry={reload} />;
  if (value === null) return <p className="nd-note">{t("settings.machines.devContainers.notReportedHelp")}</p>;
  const send = (container: DevContainer, show: boolean) => {
    setAsking(null);
    const done = show ? "settings.machines.devContainers.showRequested" : "settings.machines.devContainers.hideRequested";
    action.run(UPDATE, { show }, { ids: { machine_id: value.machine_id, docker_container_id: container.docker_container_id } }, done);
  };
  const stateText = (container: DevContainer): string => {
    if (container.requested) return t(`settings.machines.devContainers.requested.${container.requested}`);
    if (container.container_id === undefined) return t(STATE_KEYS[container.state]);
    const count = conversations(container.container_id);
    const shown = count === 0 ? t("settings.machines.devContainers.shownNone") : t("settings.machines.devContainers.shownCount", { count });
    return `${shown} ・ ${t(machine.dev_container_input ? "settings.machines.devContainers.canSend" : "settings.machines.devContainers.viewOnly")}`;
  };
  return (
    <div className="nd-machine-item" data-part="dev-containers">
      <p>{t("settings.machines.devContainers.lead")}</p>
      <ActionNotes action={action} online={online} />
      {value.items.length === 0 ? (
        <p className="nd-note">{t("settings.machines.devContainers.none")}</p>
      ) : (
        <ul>
          {value.items.map((container) => {
            const id = container.docker_container_id;
            return (
              <li key={id} data-dev-container={container.name} data-state={container.state}>
                <strong>{container.name}</strong>
                <br />
                <span className="nd-note">
                  {container.source === null ? null : `${container.source.kind} ・ ${container.source.name} ・ `}
                  {stateText(container)}
                </span>
                {container.requested || asking === id ? null : container.container_id !== undefined || container.state === "install_failed" ? (
                  <p>
                    <Button needsConnection={!online} disabled={action.busy} onClick={() => send(container, false)}>
                      {t("settings.machines.devContainers.hide")}
                    </Button>
                  </p>
                ) : container.state === "shown" ? null : (
                  <p>
                    <Button needsConnection={!online} disabled={action.busy || container.state !== "not_installed"} onClick={() => setAsking(id)}>
                      {t("settings.machines.devContainers.show")}
                    </Button>
                  </p>
                )}
                {asking === id ? (
                  <div data-part="dev-container-confirm">
                    <p>
                      <strong>{t("settings.machines.devContainers.confirm.title", { name: container.name })}</strong>
                    </p>
                    <ul>
                      {CONFIRM_KEYS.map((key) => (
                        <li key={key}>{t(key)}</li>
                      ))}
                    </ul>
                    <p>
                      <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={() => send(container, true)}>
                        {t("settings.machines.devContainers.confirm.ok")}
                      </Button>{" "}
                      <Button onClick={() => setAsking(null)}>{t("settings.machines.devContainers.confirm.cancel")}</Button>
                    </p>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <section data-part="dev-container-input">
        <h3>{t("settings.machines.devContainers.input.title")}</h3>
        {machine.dev_container_input ? (
          <p>{t("settings.machines.devContainers.input.on")}</p>
        ) : (
          <>
            <p>{t("settings.machines.devContainers.input.off")}</p>
            <DevContainerInputCommands machine={machine} />
          </>
        )}
      </section>
      <details>
        <summary>{t("settings.machines.devContainers.missing")}</summary>
        <p className="nd-note">{t("settings.machines.devContainers.missingHelp")}</p>
      </details>
      <AskDialog action={action} />
    </div>
  );
}
