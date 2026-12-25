import { SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import { type ReactNode, useEffect, useState } from "react";
import type { FrameState, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { StatusBadge } from "../ui/status-badge.tsx";
import { FieldAlert, TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { type CreateSecrets, type KeptNew, NewSecret } from "./secret-new.tsx";
import { candidatesOf, DELIVERY_KEYS, headingOf, KIND_KEYS, PassingFields, ProjectChoices, type Secret, type SecretHolder, tooLongValue, ValueField } from "./secret-parts.tsx";
import { useCancel, usePaneFocus } from "./settings/settings-pane.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, rowsOf as itemsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, errorsOf, KeptNote, ListState, rowsOf, WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";

// シークレットの一覧・登録・変更・削除（docs/nd-factory/detail/secrets.md の「フロント」）。設定の「アカウント」「チーム」とプロジェクトの設定が、
// それぞれの置き場を渡して使う。値は書くだけで、読む操作が無い。書いた値は欄の状態にだけ持ち、端末に残さない

type SecretRoute = "R9" | "R14" | "R28";

// 同じ理由のコードを、PC のコンテナの名前の重なりも使う
const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "name_taken" ? "screens.secrets.nameTaken" : reasonKey(reason));

type Send = SettingsAction["run"];
type Values = Record<string, unknown>;

// 書きかけの変更。欄の状態と同じくページの中にだけ持ち、端末に保存しない（fewer-actions.md の確認の一覧の 26）
type Draft = { value: string; kind: Secret["kind"]; delivery: Secret["delivery"]; description: string; chosen: readonly string[] };
// やめた欄と、その入力。知らせの「入力に戻る」で、同じ欄を同じ入力で開き直す
type Kept = { pane: string; edit: Draft | null; create: KeptNew | null };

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
    // どのルートもこの操作を持つが、型の引数のままでは絞れない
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
  // やめた入力と、開き直している入力。どちらも値を含むので、ページの状態にだけ持つ
  const [kept, setKept] = useState<Kept | null>(null);
  const [restoring, setRestoring] = useState<Kept | null>(null);
  // 開き直した回数。登録の欄を開いたまま前の入力に戻るとき、欄を作り直す
  const [restored, setRestored] = useState(0);
  const editing = Array.isArray(rows) ? rows.find((s) => s.secret_id === pane) : undefined;
  const open = editable && (pane === "new" || editing !== undefined);
  const box = usePaneFocus(open ? pane : null);

  const close = () => {
    setPane(null);
    setLast(null);
    setRestoring(null);
  };
  const openPane = (id: string) => {
    action.setNote(null);
    setKept(null);
    setRestoring(null);
    setPane(id);
  };
  const restore = () => {
    if (kept === null) return;
    action.setNote(null);
    setRestoring(kept);
    setRestored(restored + 1);
    setKept(null);
    setPane(kept.pane);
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
  // 1 件ずつ送り、確定したら次を送る。途中で止まったら、残りは欄に残る
  const create: CreateSecrets = ([item, ...rest], onDone) => {
    if (item === undefined) return close();
    const confirmed = () => {
      onDone(item.index);
      create(rest, onDone);
    };
    press((send) => send("secrets.create", item.values, { ids: holder }, "screens.secrets.created", confirmed));
  };
  const update = (secret: Secret, values: Values) =>
    press((send) => send("secrets.update", values, { ids: { ...holder, secret_id: secret.secret_id }, check: { version: secret.version } }, "screens.secrets.updated", close));

  const notes = last === null ? <ActionNotes action={action} online={online} /> : <WriteNotes action={action} online={online} onAnew={() => setAnew(true)} />;
  const keptNote = kept === null ? null : <KeptNote onRestore={restore} />;
  // 変更の欄は、押した行のすぐ下に開く。先に変更されて版が進んだら欄を開き直し、読み直した内容から書かせる。ほかの人の変更を黙って消さないため
  const editPane = (secret: Secret) => (
    <li key={`${secret.secret_id}-pane`} data-part="secret-pane">
      <EditForm
        key={secret.version}
        {...{ holder, frame, online, notes, secret }}
        busy={action.busy}
        initial={restoring?.pane === secret.secret_id ? restoring.edit : null}
        onCancel={close}
        onKeep={(draft) => setKept({ pane: secret.secret_id, edit: draft, create: null })}
        onSave={(values) => update(secret, values)}
      />
    </li>
  );
  const lead = (
    <>
      <p className="nd-note">{t("screens.secrets.nextStart")}</p>
      <p className="nd-note">{t("screens.secrets.risk")}</p>
    </>
  );
  let body;
  if (open && editing === undefined) {
    body = (
      <NewSecret
        key={restored}
        {...{ holder, frame, online, notes, lead }}
        busy={action.busy}
        registered={Array.isArray(rows) ? rows : []}
        restore={restoring?.pane === "new" ? restoring.create : null}
        kept={keptNote}
        onKeep={(create) => setKept({ pane: "new", edit: null, create })}
        onCreate={create}
        onCancel={close}
        onEdit={openPane}
      />
    );
  } else {
    body = (
      <>
        {open ? null : notes}
        {open ? null : keptNote}
        {read.kind === "offline" ? (
          <p className="nd-note">{t("state.offlineNotCached")}</p>
        ) : (
          <ListState rows={rows} emptyKey="screens.secrets.empty" unreadKey="screens.secrets.unread">
            {Array.isArray(rows) &&
              rows.flatMap((secret) => [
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
                  {secret.description === null ? <StatusBadge tone="waiting" labelKey="screens.secrets.detail.noUse" /> : <span className="nd-note">{secret.description}</span>}
                  <span className="nd-note">
                    {t("screens.secrets.updatedAt")} <TimeText iso={secret.updated_at} mode="absolute" />
                  </span>
                  {/* 変更の欄を開いている間は、ほかの行の操作を出さない。書きかけを黙って閉じないため */}
                  {editable && !open ? (
                    <>
                      <Button needsConnection={!online} disabled={action.busy} aria-label={t("screens.secrets.editOf", { name: secret.name })} data-opens={secret.secret_id} onClick={() => openPane(secret.secret_id)}>
                        {t("screens.secrets.edit")}
                      </Button>
                      <Button needsConnection={!online} disabled={action.busy} aria-label={t("screens.secrets.deleteOf", { name: secret.name })} onClick={() => setDeleting(secret)}>
                        {t("screens.secrets.delete")}
                      </Button>
                    </>
                  ) : null}
                </li>,
                ...(open && secret === editing ? [editPane(secret)] : []),
              ])}
          </ListState>
        )}
        {rows === "unread" && read.kind !== "offline" ? <Button onClick={read.reload}>{t("common.retry")}</Button> : null}
        {editable && !open ? (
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
      {/* 登録の欄は、ツールの検索と一覧を先に出し、案内を「登録」の前に置く */}
      {open && editing === undefined ? null : lead}
      {body}
      <ConfirmDialog
        reason="lost"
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

type EditProps = {
  secret: Secret;
  holder: SecretHolder;
  frame: FrameState;
  online: boolean;
  busy: boolean;
  notes: ReactNode;
  // 開き直す書きかけの入力。新しく開くなら null
  initial: Draft | null;
  // 書きかけのまま欄を離れるときに、その入力を渡す。「入力に戻る」で開き直すため
  onKeep: (draft: Draft) => void;
  onSave: (values: Values) => void;
  onCancel: () => void;
};

function EditForm({ secret, holder, frame, online, busy, notes, initial, onKeep, onSave, onCancel }: EditProps) {
  const { t, locale } = useI18n();
  const tool = SECRET_TOOLS.find(({ id }) => id === secret.tool);
  // 用途が未入力なら、名前から分かるツールの文を入れておく
  const use = secret.description ?? (tool !== undefined && "names" in tool ? tool.description[locale] : "");
  const saved: Draft = { value: "", kind: secret.kind, delivery: secret.delivery, description: use, chosen: secret.project_ids ?? [] };
  const [draft, setDraft] = useState<Draft>(initial ?? saved);
  const { value, kind, delivery, description, chosen } = draft;
  const [errors, setErrors] = useState<FieldErrors>({});
  const [more, setMore] = useState(false);
  const inProject = holder.holder === "project";
  const changed = value !== "" || description !== use || kind !== saved.kind || delivery !== saved.delivery || chosen.length !== saved.chosen.length || chosen.some((id) => !saved.chosen.includes(id));
  useUnsaved(changed);
  // 書きかけのまま離れても、確かめずに離れる。入力は知らせの「入力に戻る」で戻せる
  const cancel = useCancel({
    busy,
    onCancel: () => {
      onCancel();
      if (changed) onKeep(draft);
    },
  });
  const change = (next: Partial<Draft>) => setDraft((before) => ({ ...before, ...next }));
  const save = () => {
    // 用途を空にしたら、null を送って消す
    const checked = errorsOf("secrets.update", { ...holder, kind, delivery, description: description.trim() === "" ? null : description.trim(), value, ...(inProject ? {} : { project_ids: [...chosen] }) });
    const found = { ...checked.errors, ...tooLongValue(value) };
    setErrors(found);
    if (Object.keys(found).length === 0) onSave(checked.values);
  };
  const projects = candidatesOf(frame, holder);
  const Heading = headingOf(holder);
  return (
    <div ref={cancel.box} data-part="secret-form">
      <Heading tabIndex={-1} data-pane-title="">
        {t("screens.secrets.editOf", { name: secret.name })}
      </Heading>
      <ValueField label={t("fields.secrets_update.value.label")} kind={kind} value={value} onChange={(next) => change({ value: next })} errorKey={errors["value"]} busy={busy} />
      <p className="nd-note">{t(kind === "env" ? "screens.secrets.envNote" : "screens.secrets.fileNote")}</p>
      <p className="nd-note">{t(secret.has_value ? "screens.secrets.keepNote" : "screens.secrets.noValue")}</p>
      <TextField label={t("fields.secrets_update.description.label")} value={description} onChange={(next) => change({ description: next })} errorKey={errors["description"]} saved={use} />
      {/* 下に畳んだ欄に理由が出たら、開いて見せる */}
      <details open={more || ["kind", "delivery", "project_ids"].some((key) => errors[key] !== undefined)} onToggle={(event) => setMore(event.currentTarget.open)} data-part="secret-more">
        <summary>{t(inProject ? "screens.secrets.moreProject" : "screens.secrets.more")}</summary>
        <PassingFields kind={kind} delivery={delivery} onKind={(next) => change({ kind: next })} onDelivery={(next) => change({ delivery: next })} />
        {inProject ? null : (
          <fieldset className="nd-choices" data-part="projects">
            <legend>{t("fields.secrets_create.project_ids.label")}</legend>
            {projects.length === 0 ? <p className="nd-note">{t("screens.secrets.noCandidates")}</p> : null}
            <ProjectChoices frame={frame} projects={projects} chosen={chosen} onToggle={(id, on) => change({ chosen: on ? [...chosen, id] : chosen.filter((other) => other !== id) })} />
            <FieldAlert field="project_ids" errorKey={errors["project_ids"]} />
          </fieldset>
        )}
      </details>
      {notes}
      <div className="nd-pane-actions">
        <Button variant="primary" needsConnection={!online} disabled={busy} onClick={save}>
          {t("screens.secrets.save")}
        </Button>
        <Button disabled={busy} onClick={cancel.request}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}
