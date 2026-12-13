import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { useCallback, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import type { ListRow, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { ReasonField } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog, errorsOf, ListState, rowsOf } from "./shared/settings-parts.tsx";
import { INFERENCE_KEYS, PLACE_KEYS } from "./shared/sprint-keys.ts";

// R11 実行の場所。チームの既定の実行の場所と推論の手段・持ち込みのキーの一覧を出し、持ち主には変える・キーを足す・外すを出す
// （users-and-teams.md の「画面の決まり」）。メンバーには読むだけ。手元のマシンは持ち主の利用者に登録するので R14 に置き、ここからはリンクだけを出す。
// byok のキーの値は、結果の形が持たないので画面にも出ない。足すダイアログの欄は値を伏せ、確定か閉じたときに消す。
// オフラインでは「読めない」画面

type Settings = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "execution_settings.get" }>>, { ok: true }>["item"];
type ModelKey = ListRow<"model_keys.list">;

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
            // サービスの実行環境はまだ選べない（#372）。今の既定がそれなら、今の値として出す
            options={(settings.place === "hosted" ? (["hosted", "machine"] as const) : (["machine"] as const)).map((v) => ({ value: v, label: t(PLACE_KEYS[v]) }))}
            onChange={(v) => setPlace(v === "machine" ? "machine" : "hosted")}
          />
          <SelectField
            label={t("fields.execution_settings_update.inference.label")}
            value={inference}
            options={(["managed", "byok"] as const).map((v) => ({ value: v, label: t(INFERENCE_KEYS[v]) }))}
            onChange={(v) => setInference(v === "byok" ? "byok" : "managed")}
          />
          <p className="nd-note">{t("screens.execution.items.machineOnly")}</p>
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

type KeysProps = { teamId: string; keys: ModelKey[] | "loading" | "unread"; owner: boolean; action: SettingsAction; online: boolean };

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
      <ListState rows={keys} emptyKey="screens.execution.empty.keys" unreadKey="screens.execution.states.keysUnread">
        {typeof keys === "string"
          ? null
          : keys.map((k) => (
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
      </ListState>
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

export function ExecutionScreen({ client, io, frame, params }: RouteScreenProps<"R11">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  const teamId = params["teamId"] ?? "";
  const spec = useMemo(
    (): ReadSpec<"R11", Settings | null> => ({
      reads: [{ op: "execution_settings.get", item: { team_id: teamId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["execution_settings.get"] ?? null) as Settings | null,
    }),
    [teamId, returnTo],
  );
  // 持ち込みのキーは別に読み、読めなくても実行の場所を出す（API は #372 が足す）
  const keysSpec = useMemo(
    (): ReadSpec<"R11", ModelKey[]> => ({
      reads: [{ op: "model_keys.list", item: { team_id: teamId }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["model_keys.list"] ?? []) as ModelKey[],
    }),
    [teamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const keysRead = useScreenRead(keysSpec, client, io);
  const reload = useCallback(() => {
    read.reload();
    keysRead.reload();
  }, [read.reload, keysRead.reload]);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.execution.states.failed", reload });
  const owner = frame.role(null) === "owner";
  const online = io.online();
  const settings = read.kind === "rows" ? read.value : null;
  const keys = rowsOf(keysRead);

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (settings === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    // 持ち込みのキーを登録していなければ未設定の状態（#28 の設計の「いつもある設定を読む」）
    const unset = typeof keys !== "string" && keys.length === 0;
    body = (
      <div data-state={unset ? "unset" : "rows"}>
        <ActionNotes action={action} online={online} />
        <SettingsSection key={`${settings.team_id}:${settings.version}`} settings={settings} owner={owner} action={action} online={online} />
        <KeysSection teamId={teamId} keys={keys} owner={owner} action={action} online={online} />
        <p className="nd-note">
          {t("screens.execution.machinesNote")}{" "}
          <Link className="nd-link-block" to={routePath("R14")}>
            {t("screens.execution.actions.machines")}
          </Link>
        </p>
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
