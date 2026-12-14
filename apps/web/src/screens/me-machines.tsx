import { CONTAINER_CONCURRENCY_DEFAULT } from "@nd-factory/contracts/rows/local";
import collectorCompose from "@nd-factory/contracts/data/nd-relay-collector.compose.yaml?raw";
import collectorRun from "@nd-factory/contracts/data/nd-relay-collector-run.sh?raw";
import setupScript from "@nd-factory/contracts/data/nd-relay-container-setup.sh?raw";
import devCompose from "@nd-factory/contracts/data/nd-relay-dev.compose.yaml?raw";
import devComposeSetup from "@nd-factory/contracts/data/nd-relay-dev-compose-setup.sh?raw";
import devcontainerRestore from "@nd-factory/contracts/data/nd-relay-devcontainer-restore.sh?raw";
import devcontainerSave from "@nd-factory/contracts/data/nd-relay-devcontainer-save.sh?raw";
import devcontainerJson from "@nd-factory/contracts/data/nd-relay-devcontainer.json?raw";
import logsScript from "@nd-factory/contracts/data/nd-relay-logs.sh?raw";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { collectedPlaces, type PlacementData, placementLabel } from "./local/group-sessions.ts";
import { machineNotices } from "./local/machine-notices.ts";
import { MachineDot, MachineNotices } from "./local/machine-status.tsx";
import { useForgetRemovedMachines } from "./local/session-cache.ts";
import { Command, SetupMachineDialog } from "./me-machine-setup.tsx";
import { NdfAuthsPanel, ndfAuthsState, NdfAuthsSummary, useNdfAuths } from "./me-ndf-auths.tsx";
import { machineNeedsAction } from "./settings/attention.ts";
import { type SettingsItem, SettingsFrame } from "./settings/settings-frame.tsx";
import { projectNameOf, ReasonField } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog } from "./shared/settings-parts.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R19 設定の「自分のマシン」。マシンを選び、動作環境（送信の一時停止を含む）・NDF の認証（#626）・使用するチーム・コンテナ・同時実行の上限・登録の解除を項目に並べる。
// 登録はダイアログで行う（コマンド 1 つの登録と、前の手順の登録）。コンテナの操作（#617）・上限の変更（#628）は、
// それぞれの課題がこの枠に項目を足す（web-screens.md の「設定」）。一覧はつながっているときだけ読む。登録の後に状態が変わるので、間隔ごとに読み直す

type Machine = ListRow<"machines.list">;
type LocalSessionRow = ListRow<"local_sessions.list">;
type Download = ListRow<"machine_downloads.list">;
type Machines = { machines: Machine[]; sessions: LocalSessionRow[]; downloads: Download[] };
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
const REMOVAL_KEYS: Record<RemovalKind, MessageKey> = {
  no_longer_used: "screens.me.machines.removalKinds.no_longer_used",
  compromised: "screens.me.machines.removalKinds.compromised",
};

// 書き込みの結果の文言と、結果の分からない件が残ったときの「確かめ直す」「新しく送る」
function MachineWriteNotes({ action, online, onAnew }: { action: SettingsAction; online: boolean; onAnew: () => void }) {
  const { t } = useI18n();
  return (
    <>
      <ActionNotes action={action} online={online} />
      {action.left === null ? null : (
        <p>
          <Button needsConnection={!online} disabled={action.busy} onClick={onAnew}>
            {t("write.resume.anew")}
          </Button>
        </p>
      )}
    </>
  );
}

// 新しいキーで送る前の確認。照合できない間の印で止めた押下と、残った件があるときの「新しく送る」
function MachineWriteDialogs({ action, anew, onAnew, onClose }: { action: SettingsAction; anew: boolean; onAnew: () => void; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <>
      <BlindDialog action={action} />
      <ConfirmDialog
        open={anew}
        title={t("write.resume.title")}
        body={t("write.resume.body")}
        confirmLabel={t("write.resume.anew")}
        onConfirm={() => {
          onClose();
          onAnew();
        }}
        onClose={onClose}
      />
    </>
  );
}

export function MachinesScreen({ client, io, frame }: RouteScreenProps<"R19">) {
  const { t } = useI18n();
  const returnTo = routePath("R19");
  const spec = useMemo(
    (): ReadSpec<"R19", Machines> => ({
      reads: [
        { op: "machines.list", item: {}, pages: "all" },
        { op: "local_sessions.list", item: {}, pages: "all" },
        { op: "machine_downloads.list", item: {}, pages: "all" },
      ],
      offline: "unreadable",
      returnTo,
      select: (parts) => ({
        machines: rowsOf<Machine>(parts["machines.list"]),
        sessions: rowsOf<LocalSessionRow>(parts["local_sessions.list"]),
        downloads: rowsOf<Download>(parts["machine_downloads.list"]),
      }),
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload: read.reload });
  const online = io.online();
  const [search, setSearch] = useSearchParams();
  // setup はコマンド 1 つの登録、register は前の手順（init・register・install）の登録
  const [dialog, setDialog] = useState<"setup" | "register" | "update" | null>(null);
  const [removing, setRemoving] = useState<Machine | null>(null);
  const [kind, setKind] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  // 最後に押した登録解除。残った件があるときの「新しく送る」は、この押下の値を送る
  const [pressed, setPressed] = useState<{ machineId: string; values: Record<string, unknown> } | null>(null);
  const [anew, setAnew] = useState(false);
  const value = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  useForgetRemovedMachines(io.device, value);
  // 設定するマシンは ?machine= で指す。無いか一覧に無ければ先頭のマシン
  const chosen = search.get("machine");
  const machine = value?.machines.find((m) => m.machine_id === chosen) ?? value?.machines[0] ?? null;
  const auths = useNdfAuths(client, io, machine?.machine_id ?? null);

  const close = () => {
    setRemoving(null);
    setKind("");
    setReason("");
    setErrors({});
  };
  const remove = () => {
    if (removing === null) return;
    const values = { ...(kind === "" ? {} : { removal_kind: kind }), ...(reason === "" ? {} : { reason }) };
    const invalid = fieldErrorsOf(checkFields("machines.delete", values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    const machineId = removing.machine_id;
    close();
    setPressed({ machineId, values });
    action.run("machines.delete", values, { ids: { machine_id: machineId } }, "screens.me.machines.removed");
  };
  const removeAnew = () => {
    if (pressed !== null) action.runAnew("machines.delete", pressed.values, { ids: { machine_id: pressed.machineId } }, "screens.me.machines.removed");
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
    <Button variant={value?.machines.length === 0 ? "primary" : "normal"} needsConnection={!online} disabled={value === null} onClick={() => setDialog("setup")}>
      {t("screens.me.machines.register")}
    </Button>
  );

  // 読み出しの状態。マシンが無ければ empty にし、登録の項目を要対応で出す
  let state: ReactNode = null;
  if (read.kind === "loading") state = <Loading />;
  else if (read.kind === "offline") state = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (read.kind === "notFound" || read.kind === "held") state = <EmptyState kind="notFound" nextTo="/" />;
  else if (value === null) state = <ErrorNotice code="unavailable" onRetry={read.reload} />;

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
    const places = collectedPlaces(machine, value.sessions);
    items = [
      {
        id: "environment",
        title: "settings.machines.environment",
        state: machineNeedsAction(machine) ? "action" : "done",
        value: machine.state === "suspended" ? t("settings.machines.suspended") : <MachineSeen machine={machine} />,
        body: <Environment machine={machine} online={online} onUpdate={() => setDialog("update")} />,
      },
      {
        id: "auth",
        title: "settings.machines.auth.title",
        state: ndfAuthsState(auths.value),
        value: <NdfAuthsSummary value={auths.value} />,
        body: <NdfAuthsPanel client={client} io={io} machineId={machine.machine_id} value={auths.value} reload={auths.reload} />,
      },
      ...(usesTeams(machine, frame)
        ? [
            {
              id: "teams",
              title: "settings.machines.teams",
              state: "done",
              value: enabledTeamNames(machine, frame).join("・") || t("settings.machines.teamsNone"),
              body: <MachineTeams machine={machine} reload={read.reload} {...{ client, io, frame }} />,
            } satisfies SettingsItem,
          ]
        : []),
      {
        id: "containers",
        title: "settings.machines.containers",
        state: places.length === 0 ? "unset" : "done",
        value: places.length === 0 ? t("settings.machines.containersNone") : t("settings.machines.containersCount", { count: places.length }),
        body:
          places.length === 0 ? (
            <p className="nd-note">{t("settings.machines.containersNone")}</p>
          ) : (
            <ul>
              {places.map((place) => (
                <PlaceItem key={place.containerId} place={place} />
              ))}
            </ul>
          ),
      },
      {
        id: "limits",
        title: "settings.machines.limits",
        state: "done",
        value: concurrencyValue(machine, t),
        body: (
          <>
            <MachineConcurrency key={`${machine.machine_id}:${machine.container_concurrency}:${machine.machine_concurrency}`} machine={machine} reload={read.reload} client={client} io={io} />
            {machine.lanes ? <LaneRepos lanes={machine.lanes} /> : null}
          </>
        ),
      },
      {
        id: "removal",
        title: "settings.machines.removal",
        state: null,
        value: t("settings.machines.removalValue"),
        body: (
          <>
            <p>{t("settings.machines.removalLead")}</p>
            <Button needsConnection={!online} disabled={action.busy} onClick={() => setRemoving(machine)}>
              {t("screens.me.machines.remove")}
            </Button>
          </>
        ),
      },
    ];
  }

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
            <MachineWriteNotes action={{ ...action, recheck: () => action.recheckAs("screens.me.machines.removed") }} online={online} onAnew={() => setAnew(true)} />
          </>
        }
        items={items}
      />
      {dialog === "setup" ? (
        <SetupMachineDialog
          client={client}
          io={io}
          onLegacy={() => setDialog("register")}
          onClose={() => {
            setDialog(null);
            read.reload();
          }}
        />
      ) : null}
      {dialog === null || dialog === "setup" || value === null ? null : (
        <RegisterMachineDialog
          client={client}
          io={io}
          downloads={value.downloads}
          update={dialog === "update"}
          onClose={() => {
            setDialog(null);
            read.reload();
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        title={t("screens.me.machines.removeTitle")}
        body={t("screens.me.machines.removeBody", { name: removing?.name ?? "" })}
        confirmLabel={t("screens.me.machines.remove")}
        onConfirm={remove}
        onClose={close}
      >
        <SelectField
          label={t("fields.machines_delete.removal_kind.label")}
          value={kind}
          options={[
            { value: "", label: t("screens.me.machines.removalKinds.unselected") },
            ...(["no_longer_used", "compromised"] as const).map((v) => ({ value: v, label: t(REMOVAL_KEYS[v]) })),
          ]}
          onChange={setKind}
        />
        {errors["removal_kind"] === undefined ? null : (
          <p className="nd-error" role="alert">
            {t(errors["removal_kind"])}
          </p>
        )}
        <ReasonField id="nd-machine-remove-reason" label={t("fields.machines_delete.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
      </ConfirmDialog>
      <MachineWriteDialogs action={action} anew={anew} onAnew={removeAnew} onClose={() => setAnew(false)} />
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

// 動作環境。キーの置き場・収集のコンテナ・送信の一時停止の理由と戻し方・状態の知らせ（版の食い違いは更新の手順を開く）
function Environment({ machine, online, onUpdate }: { machine: Machine; online: boolean; onUpdate: () => void }) {
  const { t } = useI18n();
  return (
    <div className="nd-machine-item">
      <p>
        <MachineDot machine={machine} /> <strong>{machine.name}</strong>
      </p>
      <p className="nd-note">
        <MachineSeen machine={machine} />
      </p>
      {machine.key_storage === null ? null : <p className="nd-note">{t(KEY_STORAGE_KEYS[machine.key_storage])}</p>}
      {machine.key_storage === "file" ? <p className="nd-note">{t("screens.me.machines.keyInFile")}</p> : null}
      {machine.collector_state === null ? null : <p className="nd-note">{t(COLLECTOR_KEYS[machine.collector_state])}</p>}
      {machine.suspended_reason === null ? null : <p className="nd-note">{t(SUSPENDED_KEYS[machine.suspended_reason])}</p>}
      {machine.state === "suspended" ? <p className="nd-note">{t("screens.me.machines.suspendedHelp")}</p> : null}
      <MachineNotices
        notices={machineNotices(machine)}
        action={(notice) =>
          notice.kind === "outdated" ? (
            <Button needsConnection={!online} onClick={onUpdate}>
              {t("local.notices.updateSteps")}
            </Button>
          ) : null
        }
      />
      <p className="nd-note">{t("screens.me.machines.statusHelp")}</p>
    </div>
  );
}

type Frame = RouteScreenProps<"R19">["frame"];
const TEAMS_UPDATE = "machine_teams.update";

// 登録待ちと止めたマシンでは何も始められないので、使用するチームの項目を出さない
const usesTeams = (machine: Machine, frame: Frame) => frame.teams !== null && frame.teams.length > 0 && (machine.state === "online" || machine.state === "offline");
const enabledTeamNames = (machine: Machine, frame: Frame) => (frame.teams ?? []).filter((team) => machine.enabled_team_ids?.includes(team.team_id) ?? true).map((team) => team.name);

// 使用するチーム。1 つずつ変える。オフにするときは、動いているセッションをどうするかを選ぶまで送らない（初めから選んでおかない）
function MachineTeams({ machine, client, io, frame, reload }: { machine: Machine; client: RouteClient<"R19">; io: ScreenIo; frame: Frame; reload: () => void }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  const [turningOff, setTurningOff] = useState<{ team_id: string; name: string } | null>(null);
  const [use, setUse] = useState("");
  const [error, setError] = useState<MessageKey | undefined>(undefined);
  const teams = frame.teams ?? [];
  const send = (teamId: string, values: { use?: string }) => action.run(TEAMS_UPDATE, values, { ids: { machine_id: machine.machine_id, team_id: teamId } }, "screens.me.machines.teams.saved");
  const close = () => {
    setTurningOff(null);
    setUse("");
    setError(undefined);
  };
  const turnOff = () => {
    if (turningOff === null) return;
    const values = use === "" ? {} : { use };
    const invalid = fieldErrorsOf(checkFields(TEAMS_UPDATE, values));
    setError(invalid?.["use"]);
    if (invalid !== null) return;
    close();
    send(turningOff.team_id, values);
  };
  const projectsOf = (teamId: string) => [...(frame.projectTeams ?? [])].flatMap(([project, team]) => (team === teamId ? [projectNameOf(frame, project)] : []));
  return (
    <div data-part="machine-teams">
      <p className="nd-note">{t("screens.me.machines.teams.help")}</p>
      <ActionNotes action={action} online={online} />
      <ul>
        {teams.map((team) => (
          <li key={team.team_id}>
            <label>
              <input
                type="checkbox"
                value={team.team_id}
                checked={machine.enabled_team_ids?.includes(team.team_id) ?? true}
                disabled={!online || action.busy}
                onChange={(event) => (event.target.checked ? send(team.team_id, { use: "on" }) : setTurningOff(team))}
              />
              {team.name}
            </label>{" "}
            <span className="nd-note">{projectsOf(team.team_id).join("・")}</span>
          </li>
        ))}
      </ul>
      <p className="nd-note">{t("screens.me.machines.teams.publicHelp")}</p>
      <ConfirmDialog
        open={turningOff !== null}
        title={t("screens.me.machines.teams.offTitle")}
        body={t("screens.me.machines.teams.offBody", { team: turningOff?.name ?? "", machine: machine.name })}
        confirmLabel={t("screens.me.machines.teams.off")}
        onConfirm={turnOff}
        onClose={close}
      >
        <SelectField
          label={t("fields.machine_teams_update.use.label")}
          value={use}
          options={[
            { value: "", label: t("screens.me.machines.removalKinds.unselected") },
            { value: "off_keep", label: t("screens.me.machines.teams.offKeep") },
            { value: "off_stop", label: t("screens.me.machines.teams.offStop") },
          ]}
          onChange={setUse}
        />
        {error === undefined ? null : (
          <p className="nd-error" role="alert">
            {t(error)}
          </p>
        )}
      </ConfirmDialog>
      <BlindDialog action={action} />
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
      <TextField label={t("fields.machine_concurrency_update.container.label")} value={container} onChange={setContainer} errorKey={errors["container"]} />
      <TextField label={t("fields.machine_concurrency_update.machine.label")} value={whole} onChange={setWhole} errorKey={errors["machine"]} />
      <p className="nd-note">{t("screens.me.machines.concurrency.machineHelp")}</p>
      <p className="nd-note">{t("screens.me.machines.concurrency.keepRunning")}</p>
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={save}>
          {t("screens.me.machines.concurrency.save")}
        </Button>
      </p>
      <BlindDialog action={action} />
    </div>
  );
}

// 持ち主が install --lane-repo で許したリポジトリ
function LaneRepos({ lanes }: { lanes: Machine["lanes"] }) {
  const { t } = useI18n();
  // 反映の途中で、前の版の API の応答に項目が無いときも出さない
  if (!lanes || lanes.repos.length === 0) return null;
  return (
    <div data-part="lane-repos">
      <p>{t("screens.me.machines.laneRepos")}</p>
      <ul>
        {lanes.repos.map(({ repo, concurrency }) => (
          <li key={repo}>
            {repo} <span className="nd-note">{concurrency === null ? t("screens.me.machines.laneConcurrencyUnset") : t("screens.me.machines.laneConcurrency", { count: concurrency })}</span>
          </li>
        ))}
      </ul>
      <p className="nd-note">{t("screens.me.machines.maxLanes", { count: lanes.max_lanes })}</p>
    </div>
  );
}

function PlaceItem({ place }: { place: PlacementData }) {
  const { t } = useI18n();
  const label = placementLabel(place.kind === "host" ? { kind: "host" } : { kind: "container", id: place.containerId, name: place.name });
  return (
    <li data-place={place.containerId}>
      <span>{label.text ?? t("local.session.placeHost")}</span>
      {place.kind === "host" ? null : <code>{place.containerId}</code>}
      {place.stopped ? <StatusBadge tone="stopped" labelKey="local.session.stopped" /> : null}
      {place.lastReceivedAt === null ? null : (
        <span className="nd-note">
          {t("local.session.lastReceived")} <TimeText iso={place.lastReceivedAt} mode="relative" />
        </span>
      )}
    </li>
  );
}

// 登録の手順で打つコマンド。開発コンテナの分は contracts の data から読む（docs/operations/nd-runtime-setup.md の 2 との一致は contracts のテストが見る）
const VERIFY_COMMANDS = [
  { os: "screens.me.register.verifyMac", command: "shasum -a 256 nd-runtime.mjs" },
  { os: "screens.me.register.verifyLinux", command: "sha256sum nd-runtime.mjs" },
] as const;
const INIT_COMMAND = "node nd-runtime.mjs init";
const INSTALL_COMMAND = "node nd-runtime.mjs install";
const HOOK_COMMAND = "node nd-runtime.mjs hook-install";
const CONTAINER_HOOK_COMMANDS = `docker cp nd-runtime.mjs dev:/tmp/nd-runtime.mjs
docker exec --user vscode dev node /tmp/nd-runtime.mjs hook-install`;

/** 発行の結果。token は閉じるまでこのダイアログの状態だけが持つ */
type Registered = { token: string | null; command: string };

type RegisterProps = {
  client: RouteClient<"R19">;
  io: ScreenIo;
  downloads: readonly Download[];
  // 更新の手順として開いた（手順 (1) と install だけを出す）
  update: boolean;
  onClose: () => void;
};

// 登録の 3 ステップ。(1) 配布物と照合 (2) init とフィンガープリント (3) token と register・install と起動の仕方。
// ダイアログを閉じると部品ごと消えるので、token はどこにも残らない
function RegisterMachineDialog({ client, io, downloads, update, onClose }: RegisterProps) {
  const { t } = useI18n();
  // 一覧は閉じるときに呼び出し元が読み直す
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload: () => {} });
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [step, setStep] = useState<1 | 2>(1);
  const [fingerprint, setFingerprint] = useState("");
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [anew, setAnew] = useState(false);
  const [registered, setRegistered] = useState<Registered | null>(null);
  const download = downloads[0];
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }, []);

  // 送り直しの成功は token を null で返す。登録を解除してからやり直す案内を出す
  const onIssued = (item: Record<string, unknown>) =>
    setRegistered({ token: typeof item["token"] === "string" ? item["token"] : null, command: String(item["register_command"] ?? "") });
  const issue = (send: SettingsAction["run"]) => {
    const values = { fingerprint: fingerprint.trim(), name: name.trim() };
    const invalid = fieldErrorsOf(checkFields("machines.create", values));
    setErrors(invalid ?? {});
    if (invalid === null) send("machines.create", values, { ids: {} }, "result.confirmed", onIssued);
  };

  const stepNumber = registered === null ? step : 3;
  let body: ReactNode;
  let next: ReactNode = null;
  if (download === undefined) body = <p role="alert">{t("screens.me.register.notReady")}</p>;
  else if (registered !== null) body = <RegisterResult registered={registered} />;
  else if (step === 1) {
    body = (
      <>
        <p>{t("screens.me.register.download")}</p>
        <p>
          <a className="nd-link-block" href={download.url} download>
            {download.url}
          </a>
        </p>
        <p>
          SHA-256: <code>{download.sha256}</code>
        </p>
        {VERIFY_COMMANDS.map((v) => (
          <Command key={v.os} label={t(v.os)} text={v.command} />
        ))}
        {update ? <Command label={t("screens.me.register.update")} text={INSTALL_COMMAND} /> : null}
      </>
    );
    if (!update) {
      next = (
        <Button variant="primary" onClick={() => setStep(2)}>
          {t("screens.me.register.next")}
        </Button>
      );
    }
  } else {
    body = (
      <>
        <Command label={t("screens.me.register.init")} text={INIT_COMMAND} />
        <TextField label={t("fields.machines_create.fingerprint.label")} value={fingerprint} onChange={setFingerprint} errorKey={errors["fingerprint"]} />
        <TextField label={t("fields.machines_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
        <MachineWriteNotes
          action={{ ...action, recheck: () => action.recheckAs("result.confirmed", onIssued) }}
          online={io.online()}
          onAnew={() => setAnew(true)}
        />
      </>
    );
    // 結果の分からない件が残っている間は、「確かめ直す」を主の操作にする
    if (action.left === null) {
      next = (
        <Button variant="primary" needsConnection={!io.online()} disabled={action.busy} onClick={() => issue(action.run)}>
          {t("screens.me.register.issue")}
        </Button>
      );
    }
  }

  return (
    <>
      <dialog ref={ref} className="nd-dialog" role="dialog" aria-modal="true" aria-labelledby={heading} onCancel={onClose}>
        <h2 id={heading}>{t(update ? "screens.me.register.updateTitle" : "screens.me.register.title")}</h2>
        {download === undefined ? (
          body
        ) : (
          <div data-step={stepNumber}>
            {update ? null : <p className="nd-note">{t("screens.me.register.step", { step: stepNumber })}</p>}
            {body}
          </div>
        )}
        <div className="nd-dialog-actions">
          <Button onClick={onClose}>{t("common.close")}</Button>
          {next}
        </div>
      </dialog>
      <MachineWriteDialogs action={action} anew={anew} onAnew={() => issue(action.runAnew)} onClose={() => setAnew(false)} />
    </>
  );
}

function RegisterResult({ registered }: { registered: Registered }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const { token, command } = registered;
  if (token === null) return <p role="alert">{t("screens.me.register.tokenLost")}</p>;
  const copy = () =>
    void navigator.clipboard?.writeText(token).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  return (
    <>
      <p>{t("screens.me.register.token")}</p>
      <p>
        <code data-part="token">{token}</code>
      </p>
      <Button onClick={copy}>{t("screens.me.delegations.copy")}</Button>
      {copied ? (
        <p className="nd-note" role="status">
          {t("screens.me.delegations.copied")}
        </p>
      ) : null}
      <Command label={t("screens.me.register.register")} text={command} />
      <Command label={t("screens.me.register.install")} text={INSTALL_COMMAND} />
      <Command label={t("screens.me.register.hook")} text={HOOK_COMMAND} />
      <Command label={t("screens.me.register.noRelay")} text={t("screens.me.register.noRelayCommand")} />
      <p className="nd-note">{t("screens.me.machines.statusHelp")}</p>
      <h3>{t("screens.me.register.containerTitle")}</h3>
      <Command label={t("screens.me.register.collector")} text={collectorRun} />
      <Command label={t("screens.me.register.collectorCompose")} text={collectorCompose} />
      <Command label={t("screens.me.register.devcontainer")} text={devcontainerJson} />
      <Command label={t("screens.me.register.devCompose")} text={devCompose} />
      <Command label={t("screens.me.register.script")} text={setupScript} />
      <Command label={t("screens.me.register.logsScript")} text={logsScript} />
      <p>{t("screens.me.register.stopFirst")}</p>
      <p>{t("screens.me.register.devcontainerSetup")}</p>
      <Command label={t("screens.me.register.devcontainerSave")} text={devcontainerSave} />
      <Command label={t("screens.me.register.devcontainerRestore")} text={devcontainerRestore} />
      <Command label={t("screens.me.register.devComposeSetup")} text={devComposeSetup} />
      <p>{t("screens.me.register.backupHelp")}</p>
      <Command label={t("screens.me.register.containerHook")} text={CONTAINER_HOOK_COMMANDS} />
    </>
  );
}
