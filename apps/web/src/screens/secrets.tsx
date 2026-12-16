import { type ReactNode, useEffect, useId, useState } from "react";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { useCancel, usePaneFocus } from "./settings/settings-pane.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, rowsOf as itemsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, errorsOf, ListState, rowsOf, WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";

// シークレットの一覧・登録・変更・削除（docs/nd-factory/detail/secrets.md の「画面」）。設定の「自分」「チーム」とプロジェクトの設定が、
// それぞれの置き場を渡して使う。値は書くだけで、読む操作が無い。書いた値は欄の状態にだけ持ち、端末に残さない

type Secret = ListRow<"secrets.list">;
/** 置き場。操作のアイテムの、置き場を指す項目と同じ形 */
type SecretHolder = { holder: "user" } | { holder: "project"; project_id: string } | { holder: "team"; team_id: string };
type SecretRoute = "R9" | "R14";

const KIND_KEYS: Record<Secret["kind"], MessageKey> = { env: "screens.secrets.kinds.env", file: "screens.secrets.kinds.file" };
const DELIVERY_KEYS: Record<Secret["delivery"], MessageKey> = { always: "screens.secrets.deliveries.always", ask: "screens.secrets.deliveries.ask" };

// 同じ理由のコードを、PC のコンテナの名前の重なりも使う
const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "name_taken" ? "screens.secrets.nameTaken" : reasonKey(reason));

type Send = SettingsAction["run"];

type Props<R extends SecretRoute> = {
  client: RouteClient<R>;
  io: ScreenIo;
  frame: FrameState;
  holder: SecretHolder;
  // 登録・変更・削除を出すか。チームとプロジェクトは持ち主だけ
  editable: boolean;
  returnTo: string;
  // 読めた数を設定の項目の行へ返す。読めていなければ null
  onCount?: (count: number | null) => void;
};

export function SecretList<R extends SecretRoute>({ client, io, frame, holder, editable, returnTo, onCount }: Props<R>) {
  const { t } = useI18n();
  const spec: ReadSpec<R, Secret[]> = {
    // 2 つのルートはどちらもこの操作を持つが、型の引数のままでは絞れない
    reads: [{ op: "secrets.list" as Parameters<RouteClient<R>["call"]>[0], item: holder, pages: "all" }],
    ...(holder.holder === "project" ? { projectId: holder.project_id } : {}),
    offline: "unreadable",
    returnTo,
    select: (parts) => itemsOf<Secret>(parts["secrets.list"]),
  };
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, {
    returnTo,
    routeProjectId: holder.holder === "project" ? holder.project_id : null,
    failed: "screens.secrets.failed",
    reload: read.reload,
    rejectedKey,
  });
  const online = io.online();
  const rows = rowsOf(read);
  const count = Array.isArray(rows) ? rows.length : null;
  useEffect(() => onCount?.(count), [count, onCount]);

  // 開いている欄。"new" か、変更するシークレットの ID
  const [pane, setPane] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Secret | null>(null);
  const [anew, setAnew] = useState(false);
  // 最後に押した操作。結果が分からないときに、同じ中身を新しく送る。値を含むので、確定するか欄を閉じたら捨てる
  const [last, setLast] = useState<{ go: (send: Send) => void } | null>(null);
  const editing = Array.isArray(rows) ? rows.find((s) => s.secret_id === pane) : undefined;
  const open = editable && (pane === "new" || editing !== undefined);
  const box = usePaneFocus(open ? pane : null);

  const close = () => {
    setPane(null);
    setLast(null);
  };
  const openPane = (id: string) => {
    action.setNote(null);
    setPane(id);
  };
  const press = (go: (send: Send) => void) => {
    setLast({ go });
    go(action.run);
  };
  const remove = () => {
    if (deleting === null) return;
    const { secret_id, version } = deleting;
    setDeleting(null);
    press((send) => send("secrets.delete", undefined, { ids: { ...holder, secret_id }, check: { version } }, "screens.secrets.deleted", close));
  };
  const save = (values: Record<string, unknown>) =>
    press((send) =>
      editing === undefined
        ? send("secrets.create", values, { ids: holder }, "screens.secrets.created", close)
        : send("secrets.update", values, { ids: { ...holder, secret_id: editing.secret_id }, check: { version: editing.version } }, "screens.secrets.updated", close),
    );

  const notes = last === null ? <ActionNotes action={action} online={online} /> : <WriteNotes action={action} online={online} onAnew={() => setAnew(true)} />;
  let body;
  if (open) {
    // 先に変更されて版が進んだら欄を開き直し、読み直した内容から書かせる。ほかの人の変更を黙って消さないため
    body = <SecretForm key={editing === undefined ? "new" : editing.version} secret={editing ?? null} {...{ holder, frame, online, notes }} busy={action.busy} onSave={save} onCancel={close} />;
  } else {
    body = (
      <>
        {notes}
        {read.kind === "offline" ? (
          <p className="nd-note">{t("state.offlineNotCached")}</p>
        ) : (
          <ListState rows={rows} emptyKey="screens.secrets.empty" unreadKey="screens.secrets.unread">
            {Array.isArray(rows) &&
              rows.map((secret) => (
                <li key={secret.secret_id} className="nd-queue-row" data-secret={secret.name}>
                  <code>{secret.name}</code>
                  {secret.has_value ? null : <StatusBadge tone="waiting" labelKey="screens.secrets.noValue" />}
                  <span className="nd-note">
                    {t(KIND_KEYS[secret.kind])}・{t(DELIVERY_KEYS[secret.delivery])}
                  </span>
                  {holder.holder === "project" ? null : (
                    <span className="nd-note" data-part="projects">
                      {secret.project_ids === null || secret.project_ids.length === 0
                        ? t("screens.secrets.noProjects")
                        : t("screens.secrets.projects", { names: secret.project_ids.map((id) => projectNameOf(frame, id)).join("・") })}
                    </span>
                  )}
                  {secret.description === null ? null : <span className="nd-note">{secret.description}</span>}
                  <span className="nd-note">
                    {t("screens.secrets.updatedAt")} <TimeText iso={secret.updated_at} mode="absolute" />
                  </span>
                  {editable ? (
                    <>
                      <Button needsConnection={!online} disabled={action.busy} aria-label={t("screens.secrets.editOf", { name: secret.name })} data-opens={secret.secret_id} onClick={() => openPane(secret.secret_id)}>
                        {t("screens.secrets.edit")}
                      </Button>
                      <Button needsConnection={!online} disabled={action.busy} aria-label={t("screens.secrets.deleteOf", { name: secret.name })} onClick={() => setDeleting(secret)}>
                        {t("screens.secrets.delete")}
                      </Button>
                    </>
                  ) : null}
                </li>
              ))}
          </ListState>
        )}
        {rows === "unread" && read.kind !== "offline" ? <Button onClick={read.reload}>{t("common.retry")}</Button> : null}
        {editable ? (
          <p>
            <Button needsConnection={!online} disabled={action.busy} data-opens="new" onClick={() => openPane("new")}>
              {t("screens.secrets.add")}
            </Button>
          </p>
        ) : null}
      </>
    );
  }

  return (
    <div ref={box} data-part="secrets">
      <p className="nd-note">{t("screens.secrets.notDelivered")}</p>
      <p className="nd-note">{t("screens.secrets.risk")}</p>
      {body}
      <ConfirmDialog
        open={deleting !== null}
        title={t("screens.secrets.deleteTitle", { name: deleting?.name ?? "" })}
        body={t("screens.secrets.deleteBody")}
        confirmLabel={t("screens.secrets.delete")}
        danger
        onConfirm={remove}
        onClose={() => setDeleting(null)}
      />
      <WriteDialogs action={action} anew={anew} onAnew={() => last?.go(action.runAnew)} onClose={() => setAnew(false)} />
    </div>
  );
}

type FormProps = {
  // 変更するシークレット。登録なら null
  secret: Secret | null;
  holder: SecretHolder;
  frame: FrameState;
  online: boolean;
  busy: boolean;
  notes: ReactNode;
  onSave: (values: Record<string, unknown>) => void;
  onCancel: () => void;
};

function SecretForm({ secret, holder, frame, online, busy, notes, onSave, onCancel }: FormProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Secret["kind"]>(secret?.kind ?? "env");
  const [delivery, setDelivery] = useState<Secret["delivery"]>(secret?.delivery ?? "always");
  const [value, setValue] = useState("");
  const [description, setDescription] = useState(secret?.description ?? "");
  const saved = secret?.project_ids ?? [];
  const [chosen, setChosen] = useState<readonly string[]>(saved);
  const [errors, setErrors] = useState<FieldErrors>({});
  const groupId = useId();
  const changed =
    name !== "" ||
    value !== "" ||
    description !== (secret?.description ?? "") ||
    kind !== (secret?.kind ?? "env") ||
    delivery !== (secret?.delivery ?? "always") ||
    chosen.length !== saved.length ||
    chosen.some((id) => !saved.includes(id));
  useUnsaved(changed);
  const cancel = useCancel({ dirty: changed, busy, onCancel });
  // 渡す先に選べるプロジェクト。チームの置き場は、そのチームのものだけ
  const projects = [...(frame.projectTeams ?? [])].flatMap(([id, teamId]) => (holder.holder === "team" && teamId !== holder.team_id ? [] : [id]));

  const save = () => {
    const checked = errorsOf(secret === null ? "secrets.create" : "secrets.update", {
      ...holder,
      ...(secret === null ? { name: name.trim() } : {}),
      kind,
      delivery,
      description: description.trim(),
      value,
      ...(holder.holder === "project" ? {} : { project_ids: [...chosen] }),
    });
    setErrors(checked.errors ?? {});
    if (checked.errors === null) onSave(checked.values);
  };
  // プロジェクトの設定では、節の見出し（h2）の中に開く
  const Heading = holder.holder === "project" ? "h3" : "h2";
  const toggle = (id: string, on: boolean) => setChosen((before) => (on ? [...before, id] : before.filter((other) => other !== id)));

  return (
    <div ref={cancel.box} data-part="secret-form">
      <Heading tabIndex={-1} data-pane-title="">
        {secret === null ? t("screens.secrets.add") : t("screens.secrets.editOf", { name: secret.name })}
      </Heading>
      {secret === null ? (
        <>
          <TextField label={t("fields.secrets_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
          <p className="nd-note">{t("screens.secrets.nameNote")}</p>
        </>
      ) : null}
      <SelectField
        label={t("fields.secrets_create.kind.label")}
        value={kind}
        options={(["env", "file"] as const).map((k) => ({ value: k, label: t(KIND_KEYS[k]) }))}
        onChange={(next) => setKind(next as Secret["kind"])}
      />
      <TextField
        label={t(secret === null ? "fields.secrets_create.value.label" : "fields.secrets_update.value.label")}
        value={value}
        onChange={setValue}
        errorKey={errors["value"]}
        secret
        multiline={kind === "file"}
      />
      <p className="nd-note">{t(kind === "env" ? "screens.secrets.envNote" : "screens.secrets.fileNote")}</p>
      {secret !== null ? <p className="nd-note">{t(secret.has_value ? "screens.secrets.keepNote" : "screens.secrets.noValue")}</p> : holder.holder === "project" ? <p className="nd-note">{t("screens.secrets.emptyNote")}</p> : null}
      <SelectField
        label={t("fields.secrets_create.delivery.label")}
        value={delivery}
        options={(["always", "ask"] as const).map((d) => ({ value: d, label: t(DELIVERY_KEYS[d]) }))}
        onChange={(next) => setDelivery(next as Secret["delivery"])}
      />
      <p className="nd-note">{t("screens.secrets.deliveryNote")}</p>
      {holder.holder === "project" ? null : (
        <fieldset className="nd-choices" aria-describedby={errors["project_ids"] === undefined ? undefined : `${groupId}-error`}>
          <legend>{t("fields.secrets_create.project_ids.label")}</legend>
          {projects.length === 0 ? <p className="nd-note">{t("screens.secrets.noCandidates")}</p> : null}
          {projects.map((id) => (
            <label key={id} className="nd-choice">
              <input type="checkbox" checked={chosen.includes(id)} onChange={(event) => toggle(id, event.target.checked)} />
              <span>{projectNameOf(frame, id)}</span>
            </label>
          ))}
          {errors["project_ids"] === undefined ? null : (
            <span className="nd-error" id={`${groupId}-error`}>
              {t(errors["project_ids"])}
            </span>
          )}
        </fieldset>
      )}
      <TextField label={t("fields.secrets_create.description.label")} value={description} onChange={setDescription} errorKey={errors["description"]} saved={secret?.description ?? ""} />
      {notes}
      <div className="nd-pane-actions">
        <Button variant="primary" needsConnection={!online} disabled={busy} onClick={save}>
          {t(secret === null ? "screens.secrets.create" : "screens.secrets.save")}
        </Button>
        <Button disabled={busy} onClick={cancel.request}>
          {t("common.cancel")}
        </Button>
      </div>
      {cancel.dialog}
    </div>
  );
}
