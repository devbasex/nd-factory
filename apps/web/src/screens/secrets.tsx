import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { type RegisteredTool, SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import { type ReactNode, useEffect, useId, useState } from "react";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatNumber } from "../i18n/format.ts";
import { type MessageKey, reasonKey, secretToolKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { ToolElsewhere, ToolGuide, ToolPicker } from "./secret-tools.tsx";
import { useCancel, usePaneFocus } from "./settings/settings-pane.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, rowsOf as itemsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, errorsOf, ListState, rowsOf, WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";

// シークレットの一覧・登録・変更・削除（docs/nd-factory/detail/secrets.md の「画面」）。設定の「アカウント」「チーム」とプロジェクトの設定が、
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
type Values = Record<string, unknown>;
// 送る 1 件。index は欄の中の何番目の値か
type Sending = { index: number; values: Values };
// onDone は、1 件が確定するたびに呼ぶ
type CreateSecrets = (items: readonly Sending[], onDone: (index: number) => void) => void;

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
  let body;
  if (open) {
    const form = { holder, frame, online, notes, busy: action.busy, onCancel: close };
    body =
      editing === undefined ? (
        <NewSecret {...form} registered={Array.isArray(rows) ? rows : []} onCreate={create} onEdit={openPane} />
      ) : (
        // 先に変更されて版が進んだら欄を開き直し、読み直した内容から書かせる。ほかの人の変更を黙って消さないため
        <SecretForm key={editing.version} {...form} secret={editing} tool={null} registered={[]} onSave={([item]) => item !== undefined && update(editing, item.values)} />
      );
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
      <p className="nd-note">{t("screens.secrets.nextStart")}</p>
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

type PaneProps = {
  holder: SecretHolder;
  frame: FrameState;
  online: boolean;
  busy: boolean;
  notes: ReactNode;
  // 同じ置き場に登録済みのもの。変更の欄では使わない
  registered: readonly Secret[];
  onCancel: () => void;
};

// プロジェクトの設定では、節の見出し（h2）の中に開く
const headingOf = (holder: SecretHolder) => (holder.holder === "project" ? "h3" : "h2");

// 登録。最初にツールを選び、登録するものなら欄を、しないものなら行き先を出す
function NewSecret({ onCreate, onEdit, ...pane }: PaneProps & { onCreate: CreateSecrets; onEdit: (id: string) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const box = usePaneFocus(picked);
  const tool = SECRET_TOOLS.find(({ id }) => id === picked) ?? null;
  const Heading = headingOf(pane.holder);
  const repick = () => setPicked(null);
  let body;
  if (picked === null) body = <ToolPicker Heading={Heading} onPick={setPicked} onCancel={pane.onCancel} />;
  else if (tool === null || "names" in tool) body = <SecretForm {...pane} secret={null} tool={tool} onSave={onCreate} onEdit={onEdit} onRepick={repick} />;
  else body = <ToolElsewhere tool={tool} Heading={Heading} onRepick={repick} onCancel={pane.onCancel} />;
  return <div ref={box}>{body}</div>;
}

type FormProps = PaneProps & {
  // 変更するシークレット。登録なら null
  secret: Secret | null;
  // 登録で選んだツール。「その他」と変更なら null
  tool: RegisteredTool | null;
  onSave: CreateSecrets;
  // 登録済みの名前の変更へ移る。変更の欄では渡さない
  onEdit?: (id: string) => void;
  // ツールの選び直しへ戻る。変更の欄では渡さない
  onRepick?: () => void;
};

// 値 1 つの欄。include は登録するかで、まとめて登録するツールでだけ変えられる。done は、この欄から登録し終えたか
type Entry = { name: string; value: string; include: boolean; done: boolean };

const BLANK: Pick<RegisteredTool, "names" | "kind" | "delivery"> = { names: [""], kind: "env", delivery: "always" };
const bytesOf = (value: string) => new TextEncoder().encode(value).length;

function SecretForm({ secret, tool, holder, frame, online, busy, notes, registered, onSave, onEdit, onRepick, onCancel }: FormProps) {
  const { t, locale } = useI18n();
  const first = tool ?? { ...BLANK, ...(secret === null ? {} : { kind: secret.kind, delivery: secret.delivery }) };
  const [entries, setEntries] = useState<readonly Entry[]>(() => first.names.map((name) => ({ name, value: "", include: true, done: false })));
  const [kind, setKind] = useState<Secret["kind"]>(first.kind);
  const [delivery, setDelivery] = useState<Secret["delivery"]>(first.delivery);
  const [description, setDescription] = useState(secret?.description ?? "");
  const saved = secret?.project_ids ?? [];
  const [chosen, setChosen] = useState<readonly string[]>(saved);
  // 外れた欄の理由。値の欄ごとに持つ
  const [errors, setErrors] = useState<ReadonlyMap<number, FieldErrors>>(new Map());
  const groupId = useId();
  const changed =
    entries.some((entry, index) => !entry.done && (entry.name !== first.names[index] || entry.value !== "")) ||
    description !== (secret?.description ?? "") ||
    kind !== first.kind ||
    delivery !== first.delivery ||
    chosen.length !== saved.length ||
    chosen.some((id) => !saved.includes(id));
  useUnsaved(changed);
  const cancel = useCancel({ dirty: changed, busy, onCancel });
  // 渡す先に選べるプロジェクト。チームの置き場は、そのチームのものだけ
  const projects = [...(frame.projectTeams ?? [])].flatMap(([id, teamId]) => (holder.holder === "team" && teamId !== holder.team_id ? [] : [id]));
  const takenBy = (entry: Entry) => registered.find((row) => row.name === entry.name.trim());
  // まだ登録していない値。済んだものと登録済みの名前は送らない
  const left = entries.flatMap((entry, index) => (entry.done || !entry.include || takenBy(entry) !== undefined ? [] : [{ entry, index }]));

  const change = (index: number, next: Partial<Entry>) => setEntries((before) => before.map((entry, i) => (i === index ? { ...entry, ...next } : entry)));
  const save = () => {
    const invalid = new Map<number, FieldErrors>();
    const items = left.map(({ entry, index }): Sending => {
      const checked = errorsOf(secret === null ? "secrets.create" : "secrets.update", {
        ...holder,
        ...(secret === null ? { name: entry.name.trim() } : {}),
        kind,
        delivery,
        description: description.trim(),
        value: entry.value,
        ...(holder.holder === "project" ? {} : { project_ids: [...chosen] }),
      });
      const tooBig: FieldErrors = bytesOf(entry.value) > SECRET_VALUE_MAX_BYTES ? { value: "fields.secrets_create.value.tooLong" } : {};
      const found = { ...checked.errors, ...tooBig };
      if (Object.keys(found).length > 0) invalid.set(index, found);
      return { index, values: checked.values };
    });
    setErrors(invalid);
    // 確定した値は、ほかが残っていてもすぐに捨てる
    if (invalid.size === 0) onSave(items, (index) => change(index, { value: "", done: true }));
  };
  // 値ごとでない欄の理由は、どの値でも同じ
  const shared = [...errors.values()][0] ?? {};
  const Heading = headingOf(holder);
  const toggle = (id: string, on: boolean) => setChosen((before) => (on ? [...before, id] : before.filter((other) => other !== id)));

  const nameField = (entry: Entry, index: number) => <TextField label={t("fields.secrets_create.name.label")} value={entry.name} onChange={(name) => change(index, { name })} errorKey={errors.get(index)?.["name"]} />;
  const kindField = (
    <SelectField
      label={t("fields.secrets_create.kind.label")}
      value={kind}
      options={(["env", "file"] as const).map((k) => ({ value: k, label: t(KIND_KEYS[k]) }))}
      onChange={(next) => setKind(next as Secret["kind"])}
    />
  );
  // 値の欄。登録済みの名前なら、値を書かせずに、その行の変更へ案内する
  const valueField = (entry: Entry, index: number) => {
    const taken = takenBy(entry);
    if (taken !== undefined) {
      return (
        <div data-part="taken">
          <p role="status">{t("screens.secrets.tools.taken", { name: taken.name })}</p>
          <Button disabled={busy} onClick={() => cancel.leave(() => onEdit?.(taken.secret_id))}>
            {t("screens.secrets.editOf", { name: taken.name })}
          </Button>
        </div>
      );
    }
    const bytes = bytesOf(entry.value);
    const max = formatNumber(SECRET_VALUE_MAX_BYTES, locale);
    return (
      <>
        <TextField
          label={t(secret === null ? "fields.secrets_create.value.label" : "fields.secrets_update.value.label")}
          value={entry.value}
          onChange={(value) => change(index, { value })}
          errorKey={errors.get(index)?.["value"]}
          secret
          multiline={kind === "file"}
        />
        {kind === "file" && entry.value !== "" ? <p className="nd-note">{t("screens.secrets.tools.size", { bytes: formatNumber(bytes, locale), max })}</p> : null}
        {bytes > SECRET_VALUE_MAX_BYTES ? (
          <p className="nd-error" role="alert" data-part="too-big">
            {t("screens.secrets.tools.tooBig", { max })}
          </p>
        ) : null}
      </>
    );
  };
  const only = entries.length === 1 ? entries[0] : undefined;
  let title = t("screens.secrets.add");
  if (secret !== null) title = t("screens.secrets.editOf", { name: secret.name });
  else if (tool !== null) title = t("screens.secrets.tools.addOf", { name: t(secretToolKey(tool.id, "name")) });

  return (
    <div ref={cancel.box} data-part="secret-form">
      <Heading tabIndex={-1} data-pane-title="">
        {title}
      </Heading>
      {onRepick === undefined ? null : (
        <p>
          <Button disabled={busy} onClick={() => cancel.leave(onRepick)}>
            {t("screens.secrets.tools.repick")}
          </Button>
        </p>
      )}
      {tool === null ? null : <ToolGuide tool={tool} />}
      {only !== undefined ? (
        <>
          {secret === null ? (
            <>
              {nameField(only, 0)}
              <p className="nd-note">{t("screens.secrets.nameNote")}</p>
            </>
          ) : null}
          {kindField}
          {valueField(only, 0)}
        </>
      ) : (
        <>
          {kindField}
          <p className="nd-note">{t("screens.secrets.nameNote")}</p>
          {entries.map((entry, index) => (
            <fieldset key={first.names[index]} className="nd-secret-entry" data-entry={first.names[index]}>
              <legend>
                <code>{first.names[index]}</code>
              </legend>
              {entry.done ? (
                <StatusBadge tone="done" labelKey="screens.secrets.tools.entryDone" />
              ) : (
                <>
                  <label className="nd-choice">
                    <input type="checkbox" checked={entry.include} onChange={(event) => change(index, { include: event.target.checked })} />
                    <span>{t("screens.secrets.tools.include")}</span>
                  </label>
                  {entry.include ? (
                    <>
                      {nameField(entry, index)}
                      {valueField(entry, index)}
                    </>
                  ) : null}
                </>
              )}
            </fieldset>
          ))}
        </>
      )}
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
        <fieldset className="nd-choices" aria-describedby={shared["project_ids"] === undefined ? undefined : `${groupId}-error`}>
          <legend>{t("fields.secrets_create.project_ids.label")}</legend>
          {projects.length === 0 ? <p className="nd-note">{t("screens.secrets.noCandidates")}</p> : null}
          {projects.map((id) => (
            <label key={id} className="nd-choice">
              <input type="checkbox" checked={chosen.includes(id)} onChange={(event) => toggle(id, event.target.checked)} />
              <span>{projectNameOf(frame, id)}</span>
            </label>
          ))}
          {shared["project_ids"] === undefined ? null : (
            <span className="nd-error" id={`${groupId}-error`}>
              {t(shared["project_ids"])}
            </span>
          )}
        </fieldset>
      )}
      <TextField label={t("fields.secrets_create.description.label")} value={description} onChange={setDescription} errorKey={shared["description"]} saved={secret?.description ?? ""} />
      {notes}
      {!busy && left.length > 0 && entries.some((entry) => entry.done) ? <p className="nd-note">{t("screens.secrets.tools.partial")}</p> : null}
      <div className="nd-pane-actions">
        <Button variant="primary" needsConnection={!online} disabled={busy || left.length === 0} onClick={save}>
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
