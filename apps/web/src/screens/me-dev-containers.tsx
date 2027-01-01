import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import { useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey, Translator } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { type PlacementData, placementLabel } from "./local/group-sessions.ts";
import { DevContainerInputCommands } from "./shared/dev-container-input.tsx";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { usePollWhile } from "./shared/poll.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { RemainingNote } from "./shared/truncated-note.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R19 の「ndfコンテナ」と「その他のコンテナ」の項目（#792・#931・#956。dev-containers.md）。
// 開発コンテナは、会話の表示を選び、PC で送信と回答を許したら「ndfコンテナ」に出す。ほかは「その他のコンテナ」に出し、表示だけのものには次にすることを添える。
// PC が自分のものと確かめたコンテナだけが届く。
// 外したコンテナがあることは分からないので、件数を出さず、PC で打つコマンドを案内する。
// フロントからの送信と回答（#794）は、PC で許す。ここからは許せない。
// 会話の表示を始める・やめる（#793）は、押した後に PC が済ませるまで「準備しています」と出し、短い間隔で読み直す

type DevContainerList = ListRow<"dev_containers.list">;
type DevContainer = DevContainerList["items"][number];
type Machine = ListRow<"machines.list">;
type DevContainersRead = {
  // PC からまだ届いていなければ null、まだ読めていなければ undefined
  readonly value: DevContainerList | null | undefined;
  readonly kind: "loading" | "offline" | "error" | "ready";
  readonly reload: () => void;
};

// 「ndfコンテナ」の 1 行。会話の置き場か、会話の表示を選んだ開発コンテナか、その両方
type NdfContainer = { readonly place: PlacementData | null; readonly container: DevContainer | null };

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

// 置き場が、この開発コンテナのものか。会話のコンテナの ID が届くのは表示中だけなので、無ければ名前で見分ける。
// 置き場の名前は 64 字までで、前の手順で設置したものはホスト名（Docker のコンテナの ID の頭）になる
const isPlaceOf = ({ containerId, name }: { containerId: string; name: string | null }, container: DevContainer): boolean => {
  if (isSessionContainer(containerId)) return false;
  if (container.container_id !== undefined) return containerId === container.container_id;
  return name !== null && (name === container.name.slice(0, 64) || (name.length >= 12 && container.docker_container_id.startsWith(name)));
};

// 会話の表示を選んでいるか。PC が済ませる前でも、選んだ方に入れる。
// 止まっているコンテナは一覧から分からないので、PC が置き場を知らせ続けているかで決める（やめると、置き場は removed になる）
function isChosen(container: DevContainer, machine: Machine): boolean {
  if (container.requested) return container.requested === "show";
  if (container.state === "stopped") return (machine.places ?? []).some((p) => p.state !== "removed" && isPlaceOf({ containerId: p.container_id, name: p.container_name }, container));
  return container.state === "shown" || container.state === "install_failed";
}

/**
 * 会話の置き場と開発コンテナを、「ndfコンテナ」と「その他のコンテナ」に分ける。
 * 「ndfコンテナ」は、フロントから送信と回答もできるものだけにする（#956）。表示を選んでも PC で許していなければ、表示のみとして「その他のコンテナ」に出す。
 * 「その他のコンテナ」のコンテナの会話の置き場は、「ndfコンテナ」に出さない。
 * 一覧に無いコンテナの置き場（一覧が届かない古い nd ランタイム・つながらずに開いたとき）は、どこにも出なくならないよう「ndfコンテナ」に残す
 */
export function splitContainers(
  machine: Machine,
  places: readonly PlacementData[],
  items: readonly DevContainer[],
): { readonly ndf: readonly NdfContainer[]; readonly others: readonly DevContainer[]; readonly viewOnly: readonly DevContainer[] } {
  const chosen = items.filter((c) => isChosen(c, machine));
  const ndfItems = machine.dev_container_input === true ? chosen : [];
  const viewOnly = chosen.filter((c) => !ndfItems.includes(c));
  const others = items.filter((c) => !ndfItems.includes(c));
  const placed = places
    .filter((place) => !others.some((c) => isPlaceOf(place, c)))
    .map((place): NdfContainer => ({ place, container: ndfItems.find((c) => isPlaceOf(place, c)) ?? null }));
  // 会話がまだ無いもの（設定したばかりのもの）を先に出す
  const silent = ndfItems.filter((c) => !placed.some((row) => row.container === c)).map((container): NdfContainer => ({ place: null, container }));
  return { ndf: [...silent, ...placed], others, viewOnly };
}

/** マシンの開発コンテナを読む。PC が済ませるのを待つ間は、短い間隔で読み直す。マシンがまだ無ければ読まない */
export function useDevContainers(client: RouteClient<"R19">, io: ScreenIo, machineId: string | null): DevContainersRead {
  const spec = useMemo(
    (): ReadSpec<"R19", DevContainerList | null> => ({
      // マシンが無い間は、フロントの一覧と同じ読み出しで置き換える（中身は使わない）
      reads: machineId === null ? [{ op: "machines.list", item: {}, pages: "all" }] : [{ op: "dev_containers.list", item: { machine_id: machineId } }],
      offline: "unreadable",
      returnTo: routePath("R19"),
      select: (parts) => (machineId === null ? null : (rowsOf<DevContainerList>(parts["dev_containers.list"])[0] ?? null)),
    }),
    [machineId],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const { reload } = read;
  const ready = read.kind === "rows" || read.kind === "empty";
  const value = ready ? read.value : undefined;
  const pending = value?.items.some((c) => Boolean(c.requested)) === true;
  usePollWhile(reload, pending, PENDING_RELOAD_MS, io);
  return { value, kind: ready ? "ready" : read.kind === "loading" || read.kind === "offline" ? read.kind : "error", reload };
}

/** 「ndfコンテナ」の行に出す値 */
export function NdfContainersSummary({ rows }: { rows: readonly NdfContainer[] }) {
  const { t } = useI18n();
  if (rows.length === 0) return <>{t("settings.machines.containersNone")}</>;
  return <>{t("settings.machines.containersSummary", { total: rows.length, own: rows.filter(isOwn).length })}</>;
}

/** 「その他のコンテナ」の行に出す値 */
export function OtherContainersSummary({ value, others, viewOnly }: Pick<DevContainersRead, "value"> & { others: readonly DevContainer[]; viewOnly: readonly DevContainer[] }) {
  const { t } = useI18n();
  if (value === undefined) return null;
  if (value === null) return <>{t("settings.machines.devContainers.notReported")}</>;
  if (others.length === 0) return <>{t("settings.machines.devContainers.none")}</>;
  if (viewOnly.length === 0) return <>{t("settings.machines.devContainers.summary", { total: others.length })}</>;
  return <>{t("settings.machines.devContainers.summaryViewOnly", { total: others.length, viewOnly: viewOnly.length })}</>;
}

// 自分で作成したコンテナか。ほかは、新しいセッションごとに作られたもの
const isOwn = ({ place, container }: NdfContainer): boolean => container !== null || (place !== null && !isSessionContainer(place.containerId));

type PanelProps = {
  readonly machine: Machine;
  readonly client: RouteClient<"R19">;
  readonly io: ScreenIo;
  readonly reload: () => void;
};

// 会話の表示を始める・やめる
function useShowAction({ machine, client, io, reload }: PanelProps) {
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const send = (container: DevContainer, show: boolean) => {
    const shown = machine.dev_container_input ? "settings.machines.devContainers.showRequested" : "settings.machines.devContainers.showRequestedViewOnly";
    const done = show ? shown : "settings.machines.devContainers.hideRequested";
    action.run(UPDATE, { show }, { ids: { machine_id: machine.machine_id, docker_container_id: container.docker_container_id } }, done);
  };
  return { action, send };
}

const sourceText = ({ source }: DevContainer): string => (source === null ? "" : `${source.kind} ・ ${source.name} ・ `);

// このマシンの会話の数を、会話のコンテナの ID で数える
type Conversations = (containerId: string) => number;

// 会話の表示を選んだコンテナの状態の文
function chosenStateText(t: Translator, container: DevContainer, conversations: Conversations): string {
  if (container.requested) return t(`settings.machines.devContainers.requested.${container.requested}`);
  if (container.state === "stopped") return t("settings.machines.devContainers.stoppedChosen");
  if (container.state !== "shown") return t(STATE_KEYS[container.state]);
  const count = container.container_id === undefined ? null : conversations(container.container_id);
  return count === null ? t(STATE_KEYS.shown) : count === 0 ? t("settings.machines.devContainers.shownNone") : t("settings.machines.devContainers.shownCount", { count });
}

// フロントから表示を終了できるか。前の手順で設置したもの（会話のコンテナの ID が無い）はやめられない
const canHide = (container: DevContainer): boolean => !container.requested && (container.container_id !== undefined || container.state === "install_failed");

// 会話の表示を終える。終えられないコンテナには出さない
function HideButton({ container, online, busy, onHide }: { container: DevContainer; online: boolean; busy: boolean; onHide: () => void }) {
  const { t } = useI18n();
  if (!canHide(container)) return null;
  return (
    <p>
      <Button needsConnection={!online} disabled={busy} onClick={onHide}>
        {t("settings.machines.devContainers.hide")}
      </Button>
    </p>
  );
}

// PC が一覧を上限で切ったときの、残りの数と全部を見る方法。切るのは「ndfコンテナ」と「その他のコンテナ」に分ける前なので、どちらにも同じ文を出す
function DevContainersRemaining({ value }: Pick<DevContainersRead, "value">) {
  const { t } = useI18n();
  return <RemainingNote remaining={value?.remaining} all={t("settings.machines.devContainers.remainingAll")} />;
}

type NdfPanelProps = PanelProps & Pick<DevContainersRead, "value"> & {
  readonly rows: readonly NdfContainer[];
  readonly conversations: Conversations;
};

/** 「ndfコンテナ」の中身。開発コンテナの行には、状態・送信できること・表示の終了を添える */
export function NdfContainersPanel({ value, rows, conversations, ...panel }: NdfPanelProps) {
  const { t } = useI18n();
  const { io } = panel;
  const { action, send } = useShowAction(panel);
  const online = io.online();
  const stateText = (container: DevContainer): string => {
    const text = chosenStateText(t, container, conversations);
    return container.requested || container.state !== "shown" ? text : `${text} ・ ${t("settings.machines.devContainers.canSend")}`;
  };
  return (
    <div className="nd-machine-item" data-part="ndf-containers">
      <p>{t("settings.machines.containersLead")}</p>
      <ActionNotes action={action} online={online} />
      {rows.length === 0 ? (
        <p className="nd-note">{t("settings.machines.containersNone")}</p>
      ) : (
        <ul>
          {rows.map((row) => {
            const { place, container } = row;
            return (
              <li key={place?.containerId ?? container?.docker_container_id} data-place={place?.containerId} data-dev-container={container?.name} data-state={container?.state}>
                <strong>{container?.name ?? (place === null ? "" : placementLabel(place.containerId, place.name))}</strong>
                {place === null ? null : <code>{place.containerId}</code>}
                {isOwn(row) ? <span data-part="own-container"> ・ {t("settings.machines.ownContainer")}</span> : null}
                {place?.stopped ? <StatusBadge tone="stopped" labelKey="local.session.stopped" /> : null}
                {(place?.lastReceivedAt ?? null) === null ? null : (
                  <span className="nd-note">
                    {" ・ "}
                    {t("local.session.lastReceived")} <TimeText iso={place!.lastReceivedAt!} mode="relative" />
                  </span>
                )}
                {container === null ? null : (
                  <>
                    <br />
                    <span className="nd-note">
                      {sourceText(container)}
                      {stateText(container)}
                    </span>
                  </>
                )}
                {container === null ? null : <HideButton container={container} online={online} busy={action.busy} onHide={() => send(container, false)} />}
              </li>
            );
          })}
        </ul>
      )}
      <RemainingNote remaining={panel.machine.session_containers_remaining} all={t("settings.machines.sessionContainersRemaining")} />
      <DevContainersRemaining value={value} />
      {rows.some(({ container }) => container !== null) ? (
        <section data-part="dev-container-input">
          <h3>{t("settings.machines.devContainers.input.title")}</h3>
          <p>{t("settings.machines.devContainers.input.on")}</p>
        </section>
      ) : null}
      <AskDialog action={action} />
    </div>
  );
}

type OtherPanelProps = PanelProps &
  DevContainersRead & {
    readonly others: readonly DevContainer[];
    // others のうち、会話を表示しているが送信と回答を許していないもの
    readonly viewOnly: readonly DevContainer[];
    readonly conversations: Conversations;
  };

/** 「その他のコンテナ」の中身。「ndfコンテナ」でない開発コンテナと、2 段で「ndfコンテナ」になることと、その方法を出す。表示のみの行には、次にすること（PC で打つコマンド）と表示の終了を添える */
export function OtherContainersPanel({ value, kind, others, viewOnly, conversations, ...panel }: OtherPanelProps) {
  const { t } = useI18n();
  const { machine, io, reload } = panel;
  const { action, send } = useShowAction(panel);
  const online = io.online();
  // 会話を表示するかを聞いているコンテナ
  const [asking, setAsking] = useState<string | null>(null);
  if (kind === "loading") return <Loading />;
  if (kind === "offline") return <EmptyState kind="offlineNotCached" nextTo="/" />;
  if (kind === "error" || value === undefined) return <ErrorNotice code="unavailable" onRetry={reload} />;
  if (value === null) return <p className="nd-note">{t("settings.machines.devContainers.notReportedHelp")}</p>;
  return (
    <div className="nd-machine-item" data-part="dev-containers">
      <p>{t("settings.machines.devContainers.lead")}</p>
      <ol data-part="dev-container-steps">
        <li>{t("settings.machines.devContainers.steps.read")}</li>
        <li>{t(machine.dev_container_input ? "settings.machines.devContainers.steps.sendAllowed" : "settings.machines.devContainers.steps.send")}</li>
      </ol>
      <ActionNotes action={action} online={online} />
      {others.length === 0 ? (
        <p className="nd-note">{t("settings.machines.devContainers.none")}</p>
      ) : (
        <ul>
          {others.map((container) => {
            const id = container.docker_container_id;
            const shown = viewOnly.includes(container);
            return (
              <li key={id} data-dev-container={container.name} data-state={container.state} data-view-only={shown ? "" : undefined}>
                <strong>{container.name}</strong>
                {shown ? <span data-part="view-only"> ・ {t("settings.machines.devContainers.viewOnly")}</span> : null}
                <br />
                <span className="nd-note">
                  {sourceText(container)}
                  {shown ? chosenStateText(t, container, conversations) : t(container.requested ? `settings.machines.devContainers.requested.${container.requested}` : STATE_KEYS[container.state])}
                </span>
                {shown ? (
                  <>
                    <div data-part="dev-container-input">
                      <p>{t("settings.machines.devContainers.next")}</p>
                      <DevContainerInputCommands machine={machine} />
                    </div>
                    <HideButton container={container} online={online} busy={action.busy} onHide={() => send(container, false)} />
                  </>
                ) : null}
                {shown || container.requested || asking === id ? null : (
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
                      <Button
                        variant="primary"
                        needsConnection={!online}
                        disabled={action.busy}
                        onClick={() => {
                          setAsking(null);
                          send(container, true);
                        }}
                      >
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
      <DevContainersRemaining value={value} />
      <details>
        <summary>{t("settings.machines.devContainers.missing")}</summary>
        <p className="nd-note">{t("settings.machines.devContainers.missingHelp")}</p>
      </details>
      <AskDialog action={action} />
    </div>
  );
}
