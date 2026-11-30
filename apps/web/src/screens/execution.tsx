import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { ListRow, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { ReasonField } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog, errorsOf } from "./shared/settings-parts.tsx";
import { INFERENCE_KEYS, PLACE_KEYS } from "./shared/sprint-keys.ts";

// R11 実行の場所。チームの既定の実行の場所と推論の手段・持ち込みのキーの一覧・手元のマシンの一覧を出し、持ち主には
// 変える・キーを足す・外す・手元のマシンを登録する・外すを出す（screens.md の「設定の各画面」の R11 の行）。メンバーには読むだけ。
// byok のキーの値は、結果の形が持たないので画面にも出ない。足すダイアログの欄は値を伏せ、確定か閉じたときに消す。
// オフラインでは「読めない」画面

type Settings = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "execution_settings.get" }>>, { ok: true }>["item"];
type ModelKey = ListRow<"model_keys.list">;
type Machine = ListRow<"machines.list">;
type Detail = { settings: Settings | null; keys: ModelKey[]; machines: Machine[] };
type RemovalKind = "no_longer_used" | "compromised";

const MACHINE_STATES: Record<Machine["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  pending: { tone: "pending", key: "screens.execution.machineStates.pending" },
  online: { tone: "running", key: "screens.execution.machineStates.online" },
  offline: { tone: "neutral", key: "screens.execution.machineStates.offline" },
  // 止めたマシンは危険の赤で出し、online へ戻す操作を置かない（決定 169・170）
  suspended: { tone: "failed", key: "screens.execution.machineStates.suspended" },
};

const SUSPENDED_KEYS: Record<NonNullable<Machine["suspended_reason"]>, MessageKey> = {
  token_reused: "screens.execution.suspendedReasons.token_reused",
  owner_reported: "screens.execution.suspendedReasons.owner_reported",
};

const REMOVAL_KEYS: Record<RemovalKind, MessageKey> = {
  no_longer_used: "screens.execution.removalKinds.no_longer_used",
  compromised: "screens.execution.removalKinds.compromised",
};

function SettingsSection({ settings, owner, action, online }: { settings: Settings; owner: boolean; action: SettingsAction; online: boolean }) {
  const { t } = useI18n();
  const [place, setPlace] = useState(settings.place);
  const [inference, setInference] = useState(settings.inference);
  const submit = () => {
    const checked = errorsOf("execution_settings.update", { place, inference });
    if (checked.errors !== null) return;
    action.run(
      "execution_settings.update",
      checked.values,
      { ids: { team_id: settings.team_id }, check: { version: settings.version } },
      "screens.execution.states.changed",
    );
  };
  return (
    <section aria-label={t("screens.execution.sections.settings")} data-section="settings">
      <h2>{t("screens.execution.sections.settings")}</h2>
      {owner ? (
        <>
          <SelectField
            label={t("fields.execution_settings_update.place.label")}
            value={place}
            options={(["hosted", "machine"] as const).map((v) => ({ value: v, label: t(PLACE_KEYS[v]) }))}
            onChange={(v) => setPlace(v === "machine" ? "machine" : "hosted")}
          />
          <SelectField
            label={t("fields.execution_settings_update.inference.label")}
            value={inference}
            options={(["managed", "byok"] as const).map((v) => ({ value: v, label: t(INFERENCE_KEYS[v]) }))}
            onChange={(v) => setInference(v === "byok" ? "byok" : "managed")}
          />
          <p>
            <Button needsConnection={!online} disabled={action.busy} onClick={submit}>
              {t("screens.execution.actions.change")}
            </Button>
          </p>
        </>
      ) : (
        <DetailList
          items={[
            { name: t("screens.sprintDetail.items.place"), value: t(PLACE_KEYS[settings.place]) },
            { name: t("screens.sprintDetail.items.inference"), value: t(INFERENCE_KEYS[settings.inference]) },
          ]}
        />
      )}
    </section>
  );
}

type KeysProps = { teamId: string; keys: readonly ModelKey[]; owner: boolean; action: SettingsAction; online: boolean };

// 持ち込みのキーの一覧。行は提供元と時刻だけを持ち、キーの値も値の一部も持たない
function KeysSection({ teamId, keys, owner, action, online }: KeysProps) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const [provider, setProvider] = useState("");
  const [secret, setSecret] = useState("");
  const [removing, setRemoving] = useState<ModelKey | null>(null);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const close = () => {
    setAdding(false);
    setSecret("");
    setErrors({});
  };
  const add = () => {
    const checked = errorsOf("model_keys.create", { provider, key: secret });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    // 送った後はキーの値を画面の状態に残さない
    close();
    action.run("model_keys.create", checked.values, { ids: { team_id: teamId } }, "screens.execution.states.keyAdded", () => setProvider(""));
  };
  const remove = () => {
    if (removing === null) return;
    const checked = errorsOf("model_keys.delete", { reason });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    const target = removing;
    setRemoving(null);
    setReason("");
    action.run("model_keys.delete", checked.values, { ids: { team_id: teamId, model_key_id: target.model_key_id } }, "screens.execution.states.keyRemoved");
  };
  return (
    <section aria-label={t("screens.execution.sections.keys")} data-section="keys">
      <h2>{t("screens.execution.sections.keys")}</h2>
      {keys.length === 0 ? (
        <p className="nd-note">{t("screens.execution.empty.keys")}</p>
      ) : (
        <ul className="nd-queue">
          {keys.map((k) => (
            <li key={k.model_key_id} className="nd-queue-row" data-key={k.model_key_id}>
              <span>{k.provider}</span>
              <span className="nd-note">
                {t("screens.execution.items.addedAt")} <TimeText iso={k.created_at} mode="absolute" />
              </span>
              <span className="nd-note">
                {k.last_used_at === null ? (
                  t("screens.execution.items.neverUsed")
                ) : (
                  <>
                    {t("screens.execution.items.lastUsed")} <TimeText iso={k.last_used_at} mode="absolute" />
                  </>
                )}
              </span>
              {owner ? (
                <Button needsConnection={!online} disabled={action.busy} onClick={() => setRemoving(k)}>
                  {t("screens.execution.actions.remove")}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {owner ? (
        <p>
          <Button needsConnection={!online} disabled={action.busy} onClick={() => setAdding(true)}>
            {t("screens.execution.actions.addKey")}
          </Button>
        </p>
      ) : null}
      <ConfirmDialog
        open={adding}
        title={t("screens.execution.addKey.title")}
        body={t("screens.execution.addKey.body")}
        confirmLabel={t("screens.execution.actions.add")}
        onConfirm={add}
        onClose={close}
      >
        <TextField label={t("fields.model_keys_create.provider.label")} value={provider} onChange={setProvider} errorKey={errors["provider"]} />
        <TextField label={t("fields.model_keys_create.key.label")} value={secret} onChange={setSecret} errorKey={errors["key"]} secret />
      </ConfirmDialog>
      <ConfirmDialog
        open={removing !== null}
        title={t("screens.execution.removeKey.title")}
        body={t("screens.execution.removeKey.body", { provider: removing?.provider ?? "" })}
        confirmLabel={t("screens.execution.actions.remove")}
        onConfirm={remove}
        onClose={() => setRemoving(null)}
      >
        <ReasonField
          id="nd-key-remove-reason"
          label={t("fields.model_keys_delete.reason.label")}
          value={reason}
          onChange={setReason}
          errorKey={errors["reason"]}
        />
      </ConfirmDialog>
    </section>
  );
}

function MachineRow({ machine, owner, online, busy, onRemove }: { machine: Machine; owner: boolean; online: boolean; busy: boolean; onRemove: () => void }) {
  const { t } = useI18n();
  const state = MACHINE_STATES[machine.state];
  return (
    <li className="nd-queue-row" data-machine={machine.machine_id}>
      <span>{machine.name}</span>
      <StatusBadge tone={state.tone} labelKey={state.key} />
      {machine.suspended_reason === null ? null : <span className="nd-note">{t(SUSPENDED_KEYS[machine.suspended_reason])}</span>}
      <span className="nd-note">
        {machine.last_heartbeat_at === null ? (
          t("screens.execution.items.noHeartbeat")
        ) : (
          <>
            {t("screens.execution.items.lastHeartbeat")} <TimeText iso={machine.last_heartbeat_at} mode="absolute" />
          </>
        )}
      </span>
      <span className="nd-note">{t("screens.execution.items.maxLanes", { count: machine.max_lanes })}</span>
      <span className="nd-note">{t(machine.key_storage === "file" ? "screens.execution.items.keyInFile" : "screens.execution.items.keyInHardware")}</span>
      {machine.runtime_version === null ? null : <span className="nd-note">{t("screens.execution.items.runtime", { version: machine.runtime_version })}</span>}
      {machine.clock_skew_seconds === null ? null : (
        <span className="nd-note">{t("screens.execution.items.clockSkew", { seconds: machine.clock_skew_seconds })}</span>
      )}
      {owner ? (
        <Button needsConnection={!online} disabled={busy} onClick={onRemove}>
          {t("screens.execution.actions.remove")}
        </Button>
      ) : null}
    </li>
  );
}

type MachinesProps = { teamId: string; machines: readonly Machine[]; owner: boolean; action: SettingsAction; online: boolean };

// 手元のマシンの一覧。外すときは、外す理由の種類を必ず選ばせる（既定の選択を置かない。machine.md の決定 170）。
// 登録のダイアログは、配布物を示す読み取りの操作（名前は #7 が決める）がまだ無いので、最初の段から先へ進まない
// （配布の目録がまだ置かれていない間と同じ。machine.md の「最初の反映」）
function MachinesSection({ teamId, machines, owner, action, online }: MachinesProps) {
  const { t } = useI18n();
  const [registering, setRegistering] = useState(false);
  const [removing, setRemoving] = useState<Machine | null>(null);
  const [kind, setKind] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const remove = () => {
    if (removing === null) return;
    const checked = errorsOf("machines.delete", { removal_kind: kind, reason });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    const target = removing;
    setRemoving(null);
    setKind("");
    setReason("");
    action.run("machines.delete", checked.values, { ids: { team_id: teamId, machine_id: target.machine_id } }, "screens.execution.states.machineRemoved");
  };
  return (
    <section aria-label={t("screens.execution.sections.machines")} data-section="machines">
      <h2>{t("screens.execution.sections.machines")}</h2>
      {machines.length === 0 ? (
        <p className="nd-note">{t("screens.execution.empty.machines")}</p>
      ) : (
        <ul className="nd-queue">
          {machines.map((m) => (
            <MachineRow key={m.machine_id} machine={m} owner={owner} online={online} busy={action.busy} onRemove={() => setRemoving(m)} />
          ))}
        </ul>
      )}
      {owner ? (
        <p>
          <Button needsConnection={!online} disabled={action.busy} onClick={() => setRegistering(true)}>
            {t("screens.execution.actions.register")}
          </Button>
        </p>
      ) : null}
      <ConfirmDialog
        open={registering}
        title={t("screens.execution.register.title")}
        body={t("screens.execution.register.notReady")}
        confirmLabel={t("common.close")}
        onConfirm={() => setRegistering(false)}
        onClose={() => setRegistering(false)}
      />
      <ConfirmDialog
        open={removing !== null}
        title={t("screens.execution.removeMachine.title")}
        body={t("screens.execution.removeMachine.body", { name: removing?.name ?? "" })}
        confirmLabel={t("screens.execution.actions.remove")}
        onConfirm={remove}
        onClose={() => setRemoving(null)}
      >
        <SelectField
          label={t("fields.machines_delete.removal_kind.label")}
          value={kind}
          options={[
            { value: "", label: t("screens.execution.removalKinds.unselected") },
            ...(["no_longer_used", "compromised"] as const).map((v) => ({ value: v, label: t(REMOVAL_KEYS[v]) })),
          ]}
          onChange={setKind}
        />
        {errors["removal_kind"] === undefined ? null : (
          <p className="nd-error" role="alert">
            {t(errors["removal_kind"])}
          </p>
        )}
        <ReasonField
          id="nd-machine-remove-reason"
          label={t("fields.machines_delete.reason.label")}
          value={reason}
          onChange={setReason}
          errorKey={errors["reason"]}
        />
      </ConfirmDialog>
    </section>
  );
}

export function ExecutionScreen({ client, io, frame, params }: RouteScreenProps<"R11">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  const teamId = params["teamId"] ?? "";
  const spec = useMemo(
    (): ReadSpec<"R11", Detail> => ({
      reads: [
        { op: "execution_settings.get", item: { team_id: teamId } },
        { op: "model_keys.list", item: { team_id: teamId }, pages: "all" },
        { op: "machines.list", item: { team_id: teamId }, pages: "all" },
      ],
      offline: "unreadable",
      returnTo,
      select: (parts) => ({
        settings: (parts["execution_settings.get"] ?? null) as Settings | null,
        keys: (parts["model_keys.list"] ?? []) as ModelKey[],
        machines: (parts["machines.list"] ?? []) as Machine[],
      }),
    }),
    [teamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.execution.states.failed", reload: read.reload });
  const owner = frame.role(null) === "owner";
  const online = io.online();
  const detail = read.kind === "rows" ? read.value : null;
  const settings = detail?.settings ?? null;

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (detail === null || settings === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    // 持ち込みのキーも手元のマシンも登録していなければ未設定の状態（#28 の設計の「いつもある設定を読む」）
    const unset = detail.keys.length === 0 && detail.machines.length === 0;
    body = (
      <div data-state={unset ? "unset" : "rows"}>
        <ActionNotes action={action} online={online} />
        <SettingsSection key={`${settings.team_id}:${settings.version}`} settings={settings} owner={owner} action={action} online={online} />
        <KeysSection teamId={teamId} keys={detail.keys} owner={owner} action={action} online={online} />
        <MachinesSection teamId={teamId} machines={detail.machines} owner={owner} action={action} online={online} />
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.execution.title")} description={frame.teams?.find((x) => x.team_id === teamId)?.name} />
      {body}
      <BlindDialog action={action} />
    </>
  );
}
