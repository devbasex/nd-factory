import { CONTAINER_CONCURRENCY_DEFAULT, STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import { storageItemKind } from "@nd-factory/contracts/storage-alerts";
import { freeText, hoursOf, storageNoticeOf } from "./local/storage-notice.ts";
import { displayVersion } from "@nd-factory/contracts/version";
import { type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { STATE_TARGET } from "../app/device-copies.ts";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatDateTime } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { FieldAlert, TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { collectedPlaces } from "./local/group-sessions.ts";
import { restOf } from "./local/machine-rest.ts";
import { MachineDot } from "./local/machine-status.tsx";
import { useForgetRemovedMachines } from "./local/session-cache.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { LeftDelete } from "./local/session-left.tsx";
import { leftOn } from "./local/session-move.ts";
import { useSessionName } from "./local/session-nav.tsx";
import { NdfContainersPanel, NdfContainersSummary, OtherContainersPanel, OtherContainersSummary, splitContainers, useDevContainers } from "./me-dev-containers.tsx";
import { UpdateMachineDialog } from "./me-machine-legacy.tsx";
import { type MissingAuth, missingAuths } from "./me-ndf-auth-steps.ts";
import { type NdfAuths, NdfAuthsPanel, ndfAuthsState, NdfAuthsSummary, useNdfAuths } from "./me-ndf-auths.tsx";
import { environmentState } from "./settings/attention.ts";
import { type SettingsItem, SettingsFrame } from "./settings/settings-frame.tsx";
import { readNdfAuths } from "./setup/setup-feed.ts";
import { projectNameOf, ReasonField } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";
import { ConnectedDetach, DetachedNotice, hidesRest, useDetachedMachine, useDetachStateKey } from "./shared/connected-detach.tsx";
import { DetachButton, type DetachedMachine, DetachedSteps } from "./shared/machine-detach.tsx";
import { LocalEnvs, LocalEnvsSummary } from "./shared/local-envs.tsx";
import { MachineStateText, MachineStop } from "./shared/machine-stop.tsx";
import { MachineAlerts } from "./shared/runtime-update.tsx";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog, WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";
import { untilCleanup } from "./shared/until-cleanup.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R19 設定の「自分のマシン」。マシンを選び、動作環境（送信の一時停止を含む）・NDF の認証（#626）・使用するチーム・ndfコンテナ・その他のコンテナ（#792・#931・#956）・同時実行の上限・別の PC での再開（#2251）・登録の解除を項目に並べる。
// 登録は R20 のページで行う。コンテナの操作（#617）は、その課題がこの枠に項目を足す（web-settings.md の「設定」）。
// 一覧は端末に写しを置き、つながらないときも読める。NDF の認証は写しに置かない。登録の後に状態が変わるので、間隔ごとに読み直す

type Machine = ListRow<"machines.list">;
type LocalSessionRow = ListRow<"local_sessions.list">;
type Machines = { machines: Machine[]; sessions: LocalSessionRow[] };
type Team = { readonly team_id: string; readonly name: string };
type RemovalKind = "no_longer_used" | "compromised";

const KEY_STORAGE_KEYS: Record<NonNullable<Machine["key_storage"]>, MessageKey> = {
  secure_enclave: "screens.me.machines.keyStorage.secure_enclave",
  tpm: "screens.me.machines.keyStorage.tpm",
  file: "screens.me.machines.keyStorage.file",
};
const COLLECTOR_KEYS: Record<NonNullable<Machine["collector_state"]>, MessageKey> = {
  running: "screens.me.machines.collector.running",
  not_running: "screens.me.machines.collector.not_running",
  docker_unavailable: "screens.me.machines.collector.docker_unavailable",
  not_used: "screens.me.machines.collector.not_used",
};
const SUSPENDED_KEYS: Record<NonNullable<Machine["suspended_reason"]>, MessageKey> = {
  token_reused: "screens.me.machines.suspendedReasons.token_reused",
  owner_reported: "screens.me.machines.suspendedReasons.owner_reported",
};
const REMOVAL_KINDS: readonly RemovalKind[] = ["no_longer_used", "compromised"];
const REMOVAL_DEFAULT: RemovalKind = "no_longer_used";
// 登録を解除する 2 つの操作。無くした・壊れた PC の切り離しは、盗難・紛失を選んでおく（同じキーで登録し直せなくする、守る側）
type RemovalOp = "machines.delete" | "machine_detaches.create";
const REMOVALS: Record<RemovalOp, { kind: RemovalKind; title: MessageKey; body: MessageKey; confirm: MessageKey; done: MessageKey }> = {
  "machines.delete": { kind: REMOVAL_DEFAULT, title: "screens.me.machines.removeTitle", body: "screens.me.machines.removeBody", confirm: "screens.me.machines.remove", done: "screens.me.machines.removed" },
  "machine_detaches.create": { kind: "compromised", title: "local.detach.title", body: "local.detach.body", confirm: "local.detach.button", done: "local.detach.done" },
};
const removalOpOf = (op: string | undefined): RemovalOp => (op === "machine_detaches.create" ? op : "machines.delete");
const REMOVAL_KEYS: Record<RemovalKind, MessageKey> = {
  no_longer_used: "screens.me.machines.removalKinds.no_longer_used",
  compromised: "screens.me.machines.removalKinds.compromised",
};

/** 選んだ PC に足りない認証。本人のほかの PC の認証と比べる。ほかの PC を読めない間は、この PC だけから決める */
function useMissingAuths(client: RouteClient<"R19">, io: ScreenIo, machines: readonly Machine[], own: NdfAuths | null): readonly MissingAuth[] {
  const [auths, setAuths] = useState<ReadonlyMap<string, NdfAuths>>(new Map());
  const key = machines.length < 2 ? "" : machines.map((m) => m.machine_id).join(",");
  const online = io.online();
  useEffect(() => {
    if (!online || key === "") return;
    return untilCleanup(readNdfAuths(client, key.split(",")), setAuths);
  }, [client, online, key]);
  return useMemo(() => (own === null ? [] : missingAuths(own, machines.flatMap((m) => (m.machine_id === own.machine_id ? [] : (auths.get(m.machine_id) ?? []))))), [own, machines, auths]);
}

export function MachinesScreen({ client, io, frame }: RouteScreenProps<"R19">) {
  const { t } = useI18n();
  const returnTo = routePath("R19");
  const spec = useMemo(
    (): ReadSpec<"R19", Machines> => ({
      reads: [
        { op: "machines.list", item: {}, pages: "all" },
        { op: "local_sessions.list", item: {}, pages: "all" },
      ],
      snapshot: { kind: "own-machines", targetId: STATE_TARGET },
      offline: "readable",
      returnTo,
      select: (parts) => ({
        machines: rowsOf<Machine>(parts["machines.list"]),
        sessions: rowsOf<LocalSessionRow>(parts["local_sessions.list"]),
      }),
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload: read.reload });
  const online = io.online();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  // つながらない間は枠がチームを読めないので、端末に残したチームの名前で出す
  const stored = useContext(SessionFeedContext).teams;
  const teams = frame.teams ?? stored;
  const [updating, setUpdating] = useState(false);
  const [removing, setRemoving] = useState<{ op: RemovalOp; machine: Machine } | null>(null);
  // 切り離した PC の残りの手順。閉じるまで出す
  const [detached, setDetached] = useState<DetachedMachine | null>(null);
  // 理由の種類は「使わなくなった」を選んでおく。紛失・盗難は選び直す（fewer-actions.md の M5）
  const [kind, setKind] = useState<RemovalKind>(REMOVAL_DEFAULT);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  // 最後に押した登録解除。残った件があるときの「新しく送る」は、この押下の値を送る
  const [pressed, setPressed] = useState<{ op: RemovalOp; machineId: string; values: Record<string, unknown> } | null>(null);
  const [anew, setAnew] = useState(false);
  const value = valueOf(read);
  // 写しは前に読んだ一覧なので、マシンが消えたかの判定には使わない
  const fresh = read.kind === "empty" || (read.kind === "rows" && !read.stale);
  useForgetRemovedMachines(io.device, fresh ? value : null);
  const leaving = useDetachedMachine(fresh ? (value?.machines ?? null) : null, read.reload, io);
  const detachStateOf = useDetachStateKey();
  // 設定するマシンは ?machine= で指す。無いか一覧に無ければ先頭のマシン
  const chosen = search.get("machine");
  const machine = value?.machines.find((m) => m.machine_id === chosen) ?? value?.machines[0] ?? null;
  const auths = useNdfAuths(client, io, machine?.machine_id ?? null);
  const missing = useMissingAuths(client, io, value?.machines ?? [], auths.value);
  const devContainers = useDevContainers(client, io, machine?.machine_id ?? null);

  const close = () => {
    setRemoving(null);
    setKind(REMOVAL_DEFAULT);
    setReason("");
    setErrors({});
  };
  const startRemoval = (op: RemovalOp, target: Machine) => {
    setKind(REMOVALS[op].kind);
    setRemoving({ op, machine: target });
  };
  // 確定したら、切り離しだけ残りの手順を出す。PC は一覧から消えるので、名前は今の一覧から取る
  const showSteps = (item: Record<string, unknown>) => {
    const { machine_id, secret_names } = item;
    leaving.forget(String(machine_id));
    if (Array.isArray(secret_names)) setDetached({ name: value?.machines.find((m) => m.machine_id === machine_id)?.name ?? String(machine_id), secretNames: secret_names.map(String) });
  };
  const remove = () => {
    if (removing === null) return;
    const { op, machine: target } = removing;
    const values = { removal_kind: kind, ...(reason === "" ? {} : { reason }) };
    const invalid = fieldErrorsOf(checkFields(op, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    const machineId = target.machine_id;
    close();
    setPressed({ op, machineId, values });
    action.run(op, values, { ids: { machine_id: machineId } }, REMOVALS[op].done, showSteps);
  };
  const removeAnew = () => {
    if (pressed !== null) action.runAnew(pressed.op, pressed.values, { ids: { machine_id: pressed.machineId } }, REMOVALS[pressed.op].done, showSteps);
  };
  const choose = (machineId: string) =>
    setSearch(
      (before) => {
        const next = new URLSearchParams(before);
        next.set("machine", machineId);
        return next;
      },
      { replace: true },
    );
  const registerButton = (
    <Button variant={value?.machines.length === 0 ? "primary" : "normal"} needsConnection={!online} disabled={value === null} onClick={() => navigate(routePath("R20"))}>
      {t("screens.me.machines.register")}
    </Button>
  );

  // 読み出しの状態。マシンが無ければ empty にし、登録の項目を要対応で出す
  let state: ReactNode;
  if (value !== null) state = null;
  else if (read.kind === "loading") state = <Loading />;
  else if (read.kind === "offline") state = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (read.kind === "notFound" || read.kind === "held") state = <EmptyState kind="notFound" nextTo="/" />;
  else state = <ErrorNotice code="unavailable" onRetry={read.reload} />;

  let items: SettingsItem[] = [];
  if (value !== null && machine === null) {
    items = [
      {
        id: "register",
        title: "settings.machines.register",
        state: "action",
        value: t("settings.machines.registerValue"),
        body: (
          <>
            <p>{t("settings.machines.registerLead")}</p>
            {registerButton}
          </>
        ),
      },
    ];
  } else if (value !== null && machine !== null) {
    // このマシンの会話の数を、会話のコンテナの ID で数える
    const conversations = (containerId: string) => value.sessions.filter((s) => s.machine_id === machine.machine_id && s.container_id === containerId).length;
    const detachState = detachStateOf(machine);
    const { ndf, others, viewOnly } = splitContainers(machine, collectedPlaces(machine, value.sessions), devContainers.value?.items ?? []);
    items = [
      {
        id: "environment",
        title: "settings.machines.environment",
        state: environmentState(machine),
        value: machine.state === "suspended" ? t("settings.machines.suspended") : detachState !== null ? t(detachState) : restOf(machine) === null ? <MachineSeen machine={machine} /> : <MachineStateText machine={machine} />,
        body: <Environment machine={machine} client={client} io={io} reload={read.reload} onUpdate={() => setUpdating(true)} detach={<DetachButton machine={machine} online={online} busy={action.busy} onPress={() => startRemoval("machine_detaches.create", machine)} />} />,
      },
      {
        // フィーチャートグル local_environment が Off の間は、枠が出さない（settings/served-items.ts）
        id: "local-env",
        title: "local.env.title",
        state: null,
        value: <LocalEnvsSummary {...{ client, io, returnTo }} target={{ machineId: machine.machine_id }} />,
        body: <LocalEnvs {...{ client, io, returnTo }} target={{ machineId: machine.machine_id }} />,
      },
      {
        id: "auth",
        title: "settings.machines.auth.title",
        state: ndfAuthsState(auths.value),
        value: <NdfAuthsSummary value={auths.value} />,
        body: <NdfAuthsPanel client={client} io={io} machineId={machine.machine_id} value={auths.value} missing={missing} reload={auths.reload} />,
      },
      ...(usesTeams(machine, teams)
        ? [
            {
              id: "teams",
              title: "settings.machines.teams",
              state: "done",
              value: enabledTeamNames(machine, teams).join("・") || t("settings.machines.teamsNone"),
              body: <MachineTeams machine={machine} reload={read.reload} teams={teams} {...{ client, io, frame }} />,
            } satisfies SettingsItem,
          ]
        : []),
      {
        id: "containers",
        title: "settings.machines.containers",
        state: ndf.length === 0 ? "unset" : "done",
        value: <NdfContainersSummary rows={ndf} />,
        body: (
          <NdfContainersPanel
            machine={machine}
            client={client}
            io={io}
            reload={devContainers.reload}
            rows={ndf}
            conversations={conversations}
          />
        ),
      },
      {
        id: "dev-containers",
        title: "settings.machines.devContainers.title",
        state: null,
        value: <OtherContainersSummary value={devContainers.value} others={others} viewOnly={viewOnly} />,
        body: <OtherContainersPanel machine={machine} client={client} io={io} others={others} viewOnly={viewOnly} conversations={conversations} {...devContainers} />,
      },
      {
        id: "limits",
        title: "settings.machines.limits",
        state: "done",
        value: concurrencyValue(machine, t),
        body: (
          <MachineConcurrency key={`${machine.machine_id}:${machine.container_concurrency}:${machine.machine_concurrency}`} machine={machine} reload={read.reload} client={client} io={io} />
        ),
      },
      {
        // フィーチャートグル session_move が Off の間は、枠が出さない（settings/served-items.ts）
        id: "session-carry",
        title: "settings.machines.sessionCarry",
        state: makesCarries(machine) ? "done" : "unset",
        value: t(makesCarries(machine) ? "settings.machines.sessionCarryOn" : "settings.machines.sessionCarryOff"),
        body: <SessionCarry machine={machine} client={client} io={io} reload={read.reload} />,
      },
      {
        id: "removal",
        title: "settings.machines.removal",
        state: null,
        value: t("settings.machines.removalValue"),
        body: (
          <>
            <p>{t("settings.machines.removalLead")}</p>
            <Button needsConnection={!online} disabled={action.busy} onClick={() => startRemoval("machines.delete", machine)}>
              {t("screens.me.machines.remove")}
            </Button>
          </>
        ),
      },
    ];
  }

  const removal = REMOVALS[removing?.op ?? "machines.delete"];
  const selector =
    value === null || value.machines.length === 0 ? null : (
      <div className="nd-settings-selector" data-part="machine-select">
        <SelectField
          label={t("settings.machines.choose")}
          value={machine?.machine_id ?? ""}
          options={value.machines.map((m) => ({ value: m.machine_id, label: m.name }))}
          onChange={choose}
        />
        {registerButton}
      </div>
    );

  return (
    <div data-part="local-machines" data-machine={machine?.machine_id} data-state={value === null ? undefined : value.machines.length === 0 ? "empty" : "rows"}>
      <SettingsFrame
        tab="machines"
        selector={selector}
        notice={
          <>
            {state}
            {detached === null ? null : <DetachedSteps detached={detached} onClose={() => setDetached(null)} />}
            {leaving.name === null ? null : <DetachedNotice name={leaving.name} onClose={leaving.close} />}
            <WriteNotes action={{ ...action, recheck: () => action.recheckAs(REMOVALS[removalOpOf(action.left?.operation)].done, showSteps) }} online={online} onAnew={() => setAnew(true)} />
          </>
        }
        items={items}
      />
      {updating && machine != null ? <UpdateMachineDialog machine={machine} client={client} io={io} onClose={() => setUpdating(false)} /> : null}
      <ConfirmDialog
        reason="lost"
        open={removing !== null}
        title={t(removal.title)}
        body={t(removal.body, { name: removing?.machine.name ?? "" })}
        confirmLabel={t(removal.confirm)}
        onConfirm={remove}
        onClose={close}
      >
        <SelectField
          label={t("fields.machines_delete.removal_kind.label")}
          value={kind}
          options={REMOVAL_KINDS.map((v) => ({ value: v, label: t(REMOVAL_KEYS[v]) }))}
          onChange={(next) => setKind(REMOVAL_KINDS.find((v) => v === next) ?? REMOVAL_DEFAULT)}
        />
        <FieldAlert errorKey={errors["removal_kind"]} />
        <ReasonField id="nd-machine-remove-reason" label={t("fields.machines_delete.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
      </ConfirmDialog>
      <WriteDialogs action={action} anew={anew} onAnew={removeAnew} onClose={() => setAnew(false)} />
    </div>
  );
}

// 最後に受けた時刻。受けたことが無ければその旨
function MachineSeen({ machine }: { machine: Machine }) {
  const { t } = useI18n();
  if (machine.last_heartbeat_at === null) return <>{t("local.machines.noHeartbeat")}</>;
  return (
    <>
      {t("local.session.lastReceived")} <TimeText iso={machine.last_heartbeat_at} mode="relative" />
    </>
  );
}

type EnvironmentProps = { machine: Machine; client: RouteClient<"R19">; io: ScreenIo; reload: () => void };

// 動作環境。休ませる・戻す（#1924）・キーの置き場・収集のコンテナ・送信の一時停止の理由と戻し方・状態の知らせと nd ランタイムの更新（#700）
function Environment({ machine, client, io, reload, onUpdate, detach }: EnvironmentProps & { onUpdate: () => void; detach: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="nd-machine-item">
      <p>
        <MachineDot machine={machine} /> <strong>{machine.name}</strong>
      </p>
      <p className="nd-note">
        <MachineSeen machine={machine} />
      </p>
      {hidesRest(machine) ? null : <MachineStop key={machine.machine_id} machine={machine} client={client} io={io} reload={reload} />}
      <ConnectedDetach key={`detach ${machine.machine_id}`} machine={machine} client={client} io={io} reload={reload} />
      {detach}
      {machine.key_storage === null ? null : <p className="nd-note">{t(KEY_STORAGE_KEYS[machine.key_storage])}</p>}
      {machine.key_storage === "file" ? <p className="nd-note">{t("screens.me.machines.keyInFile")}</p> : null}
      {machine.collector_state === null ? null : <p className="nd-note">{t(COLLECTOR_KEYS[machine.collector_state])}</p>}
      {machine.suspended_reason === null ? null : <p className="nd-note">{t(SUSPENDED_KEYS[machine.suspended_reason])}</p>}
      {machine.state === "suspended" ? <p className="nd-note">{t("screens.me.machines.suspendedHelp")}</p> : null}
      {machine.runtime_version === null ? null : (
        <p className="nd-note" data-part="runtime-version">
          {t("screens.me.machines.runtimeVersion", { version: displayVersion(machine.runtime_version) })}
        </p>
      )}
      <MachineStorage machine={machine} />
      <LeftSessions machine={machine} client={client} io={io} />
      <MachineAlerts
        machine={machine}
        client={client}
        io={io}
        returnTo={routePath("R19")}
        reload={reload}
        steps={
          <Button needsConnection={!io.online()} onClick={onUpdate}>
            {t("local.notices.updateSteps")}
          </Button>
        }
      />
      <AutoUpdate machine={machine} client={client} io={io} reload={reload} />
      <p className="nd-note">{t("screens.me.machines.statusHelp")}</p>
    </div>
  );
}

// PC 本体のストレージ（disk-space.md の「フロント」）。段階・空き・見込み・内訳の上位と、今の知らせ。端末に残した前の写しには項目が無い
function MachineStorage({ machine }: { machine: Machine }) {
  const { t, locale, timeZone } = useI18n();
  const storage = machine.storage ?? null;
  const notice = storageNoticeOf(machine);
  return (
    <div data-part="machine-storage">
      <p>
        <strong>{t("storage.title")}</strong>
      </p>
      {storage === null ? (
        <p className="nd-note">{t("storage.unmeasured")}</p>
      ) : (
        <>
          <p className="nd-note" data-stage={storage.stage}>
            {t("storage.stageLine", { stage: t(`storage.stages.${storage.stage}`) })}
            {t("storage.join")}
            {t("storage.freeOf", { free: freeText(storage.free_bytes), total: freeText(storage.total_bytes) })}
            {storage.forecast_seconds != null && storage.forecast_seconds > 0 ? `${t("storage.join")}${t("storage.forecast", { hours: hoursOf(storage.forecast_seconds) })}` : null}
          </p>
          {storage.top.length === 0 ? null : (
            <>
              <p className="nd-note">{t("storage.top")}</p>
              <ul className="nd-note">
                {storage.top.map((item) => (
                  <li key={item.name}>{t("storage.item", { name: t(`storage.items.${storageItemKind(item.name)}`), size: freeText(item.bytes) })}</li>
                ))}
              </ul>
            </>
          )}
          <p className="nd-note">{t("storage.measuredAt", { time: formatDateTime(storage.measured_at, { locale, timeZone }) })}</p>
        </>
      )}
      {machine.reserve_missing === true ? <p className="nd-note">{t("storage.reserveMissing")}</p> : null}
      {notice === null ? null : <p className="nd-note" data-part="machine-storage-notice">{t(`storage.actions.${notice.action}`)}</p>}
    </div>
  );
}

// ストレージの片付けの候補。別の PC で再開した後に、この PC に残っているセッション（session-move.md の「元の PC に残る分」）。人が選んで消し、片付けの AI には渡さない
function LeftSessions({ machine, client, io }: Omit<EnvironmentProps, "reload">) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const nameOf = useSessionName(feed);
  const rows = leftOn(feed, machine.machine_id);
  if (rows.length === 0) return null;
  return (
    <div data-part="machine-left">
      <p>
        <strong>{t("storage.left.title")}</strong>
      </p>
      <p className="nd-note">{t("storage.left.help")}</p>
      <ul className="nd-queue">
        {rows.map((row) => (
          <li key={row.session_id}>
            <span>{nameOf(row)}</span>
            <LeftDelete client={client} io={io} feed={feed} container={row} returnTo={routePath("R19")} />
          </li>
        ))}
      </ul>
    </div>
  );
}

// nd ランタイムを自動で更新するか。何も決めていなければオン
function AutoUpdate({ machine, client, io, reload }: EnvironmentProps) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  const update = machine.runtime_update ?? null;
  if (update === null) return null;
  return (
    <div data-part="auto-update">
      <label>
        <input
          type="checkbox"
          checked={update.auto}
          disabled={!online || action.busy}
          onChange={(event) => action.run("machine_auto_update.update", { enabled: event.target.checked }, { ids: { machine_id: machine.machine_id } }, "screens.me.machines.autoUpdate.saved")}
        />
        {t("fields.machine_auto_update_update.enabled.label")}
      </label>
      <p className="nd-note">{t("screens.me.machines.autoUpdate.help")}</p>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </div>
  );
}

// この項目ができる前に端末へ置いた写しには無い。何も決めていないのと同じく、作る
const makesCarries = (machine: Machine): boolean => machine.session_carry ?? true;

// 停止したときに、別の PC で再開するためのコピーを作るか（session-move.md の「コピーを作る時」）。戻せるので確認を出さない
function SessionCarry({ machine, client, io, reload }: EnvironmentProps) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  return (
    <div data-part="session-carry">
      <label>
        <input
          type="checkbox"
          checked={makesCarries(machine)}
          disabled={!online || action.busy}
          onChange={(event) => action.run("machine_session_carry.update", { enabled: event.target.checked }, { ids: { machine_id: machine.machine_id } }, "screens.me.machines.sessionCarry.saved")}
        />
        {t("fields.machine_session_carry_update.enabled.label")}
      </label>
      <p className="nd-note">{t("screens.me.machines.sessionCarry.help")}</p>
      <p className="nd-note">{t("screens.me.machines.sessionCarry.offHelp")}</p>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </div>
  );
}

type Frame = RouteScreenProps<"R19">["frame"];
const TEAMS_UPDATE = "machine_teams.update";

// 登録待ちと止めたマシンでは何も始められないので、使用するチームの項目を出さない
const usesTeams = (machine: Machine, teams: readonly Team[] | null) => teams !== null && teams.length > 0 && (machine.state === "online" || machine.state === "offline");
const enabledTeamNames = (machine: Machine, teams: readonly Team[] | null) => (teams ?? []).filter((team) => machine.enabled_team_ids?.includes(team.team_id) ?? true).map((team) => team.name);

// 動いているか準備しているセッションのコンテナか。止めている途中と止まったものは数えない
const isActiveContainer = (state: string): boolean => state !== "stopping" && !STOPPED_CONTAINER_STATES.some((stopped) => stopped === state);

// 使用するチーム。1 つずつ変える。オフは戻せるので確認を出さず、チェックを外したら「終わるまで続ける」で送る。
// そのチームのセッションがこの PC で動いていれば、結果の知らせに「今すぐ停止」を添える（fewer-actions.md の M3）
function MachineTeams({ machine, teams, client, io, frame, reload }: { machine: Machine; teams: readonly Team[] | null; client: RouteClient<"R19">; io: ScreenIo; frame: Frame; reload: () => void }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  const { containers } = useContext(SessionFeedContext);
  // オフにしたチームと、そのとき動いていたセッションの数。次の操作をするまで「今すぐ停止」を出す
  const [running, setRunning] = useState<{ team: Team; count: number } | null>(null);
  const send = (teamId: string, use: "on" | "off_keep" | "off_stop", onConfirmed?: () => void) =>
    action.run(TEAMS_UPDATE, { use }, { ids: { machine_id: machine.machine_id, team_id: teamId } }, use === "off_stop" ? "screens.me.machines.teams.stopped" : "screens.me.machines.teams.saved", onConfirmed);
  const teamOf = new Map(frame.projectTeams ?? []);
  const runningOf = (teamId: string) => containers.filter((c) => c.machine_id === machine.machine_id && teamOf.get(c.project_id) === teamId && isActiveContainer(c.state)).length;
  const change = (team: Team, on: boolean) => {
    setRunning(null);
    if (on) {
      send(team.team_id, "on");
      return;
    }
    const count = runningOf(team.team_id);
    send(team.team_id, "off_keep", count === 0 ? undefined : () => setRunning({ team, count }));
  };
  const stopNow = () => {
    if (running === null) return;
    setRunning(null);
    send(running.team.team_id, "off_stop");
  };
  const projectsOf = (teamId: string) => [...(frame.projectTeams ?? [])].flatMap(([project, team]) => (team === teamId ? [projectNameOf(frame, project)] : []));
  return (
    <div data-part="machine-teams">
      <p className="nd-note">{t("screens.me.machines.teams.help")}</p>
      <p className="nd-note">{t("screens.me.machines.teams.offHelp")}</p>
      <ActionNotes action={action} online={online} />
      {running === null ? null : (
        <div data-part="machine-teams-running">
          <p>{t("screens.me.machines.teams.runningNote", { team: running.team.name, count: running.count })}</p>
          <Button needsConnection={!online} disabled={action.busy} onClick={stopNow}>
            {t("screens.me.machines.teams.stopNow")}
          </Button>
        </div>
      )}
      <ul className="nd-queue">
        {(teams ?? []).map((team) => (
          <li key={team.team_id}>
            <label>
              <input
                type="checkbox"
                value={team.team_id}
                checked={machine.enabled_team_ids?.includes(team.team_id) ?? true}
                disabled={!online || action.busy}
                onChange={(event) => change(team, event.target.checked)}
              />
              {team.name}
            </label>
            <span className="nd-note">{projectsOf(team.team_id).join("・")}</span>
          </li>
        ))}
      </ul>
      <p className="nd-note">{t("screens.me.machines.teams.publicHelp")}</p>
      <AskDialog action={action} />
    </div>
  );
}

const CONCURRENCY_UPDATE = "machine_concurrency.update";

// 項目の要約。持ち主が決めていない段は既定（マシン全体はメモリから決めるので「自動」）
function concurrencyValue(machine: Machine, t: ReturnType<typeof useI18n>["t"]): string {
  const container = machine.container_concurrency ?? CONTAINER_CONCURRENCY_DEFAULT;
  const whole = machine.machine_concurrency ?? null;
  return whole === null ? t("screens.me.machines.concurrency.valueAuto", { container }) : t("screens.me.machines.concurrency.value", { container, machine: whole });
}

// 入れた数。空は undefined（マシン全体では既定に戻す）、整数でなければ NaN にして、操作の入力欄の形に断らせる
const countOf = (text: string): number | undefined => (text.trim() === "" ? undefined : /^\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN);

// 同時実行の上限（#628）。コンテナごととマシン全体の 2 段。マシン全体を空にすると、メモリから決める既定に戻す。
// 保存すると nd ランタイムが次のハートビートで受け、動いているものを止めずに効かせる
function MachineConcurrency({ machine, client, io, reload }: { machine: Machine; client: RouteClient<"R19">; io: ScreenIo; reload: () => void }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  const [container, setContainer] = useState(String(machine.container_concurrency ?? CONTAINER_CONCURRENCY_DEFAULT));
  const [whole, setWhole] = useState(String(machine.machine_concurrency ?? ""));
  const [errors, setErrors] = useState<FieldErrors>({});
  const save = () => {
    const values = { ...(countOf(container) === undefined ? {} : { container: countOf(container) }), machine: countOf(whole) ?? null };
    const invalid = fieldErrorsOf(checkFields(CONCURRENCY_UPDATE, values));
    setErrors(invalid ?? {});
    if (invalid === null) action.run(CONCURRENCY_UPDATE, values, { ids: { machine_id: machine.machine_id } }, "screens.me.machines.concurrency.saved");
  };
  return (
    <div data-part="machine-concurrency">
      <p>{t("screens.me.machines.concurrency.help")}</p>
      <ActionNotes action={action} online={online} />
      <TextField label={t("fields.machine_concurrency_update.container.label")} value={container} onChange={setContainer} errorKey={errors["container"]} saved={String(machine.container_concurrency ?? CONTAINER_CONCURRENCY_DEFAULT)} />
      <TextField label={t("fields.machine_concurrency_update.machine.label")} value={whole} onChange={setWhole} errorKey={errors["machine"]} saved={String(machine.machine_concurrency ?? "")} />
      <p className="nd-note">{t("screens.me.machines.concurrency.machineHelp")}</p>
      <p className="nd-note">{t("screens.me.machines.concurrency.keepRunning")}</p>
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={save}>
          {t("screens.me.machines.concurrency.save")}
        </Button>
      </p>
      <AskDialog action={action} />
    </div>
  );
}
