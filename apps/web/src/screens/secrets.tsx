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
import { FieldError, TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { ToolElsewhere, ToolGuide, ToolPicker } from "./secret-tools.tsx";
import { useCancel, usePaneFocus } from "./settings/settings-pane.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, rowsOf as itemsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, errorsOf, KeptNote, ListState, rowsOf, WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";

// シークレットの一覧・登録・変更・削除（docs/nd-factory/detail/secrets.md の「フロント」）。設定の「アカウント」「チーム」とプロジェクトの設定が、
// それぞれの置き場を渡して使う。値は書くだけで、読む操作が無い。書いた値は欄の状態にだけ持ち、端末に残さない

type Secret = ListRow<"secrets.list">;
/** 置き場。操作のアイテムの、置き場を指す項目と同じ形 */
type SecretHolder = { holder: "user" } | { holder: "project"; project_id: string } | { holder: "team"; team_id: string };
type SecretRoute = "R9" | "R14" | "R28";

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

// 書きかけの入力。欄の状態と同じくページの中にだけ持ち、端末に保存しない（fewer-actions.md の確認の一覧の 26）
type Draft = { entries: readonly Entry[]; kind: Secret["kind"]; delivery: Secret["delivery"]; description: string; chosen: readonly string[] };
// やめた欄と、その入力。知らせの「入力に戻る」で、同じ欄を同じ入力で開き直す。tool は登録で選んでいたツール
type Kept = { pane: string; tool: string | null; draft: Draft };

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
  const form = { holder, frame, online, notes, busy: action.busy, onCancel: close };
  const initialOf = (id: string) => (restoring?.pane === id ? restoring : null);
  // 変更の欄は、押した行のすぐ下に開く。先に変更されて版が進んだら欄を開き直し、読み直した内容から書かせる。ほかの人の変更を黙って消さないため
  const editPane = (secret: Secret) => (
    <li key={`${secret.secret_id}-pane`} data-part="secret-pane">
      <SecretForm
        key={secret.version}
        {...form}
        secret={secret}
        tool={null}
        registered={[]}
        initial={initialOf(secret.secret_id)?.draft}
        onKeep={(draft) => setKept({ pane: secret.secret_id, tool: null, draft })}
        onSave={([item]) => item !== undefined && update(secret, item.values)}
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
        {...form}
        restore={initialOf("new")}
        registered={Array.isArray(rows) ? rows : []}
        onKeep={(next) => setKept(next)}
        onCreate={create}
        onEdit={openPane}
      />
    );
  } else {
    body = (
      <>
        {open ? null : notes}
        {kept === null || open ? null : (
          <KeptNote onRestore={restore} />
        )}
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
                  {secret.description === null ? null : <span className="nd-note">{secret.description}</span>}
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
      {/* 欄を開いている間は、名前・値・「登録」を上に並べるため、案内を欄の後へ回す */}
      {open ? null : lead}
      {body}
      {open ? lead : null}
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

/** 名前が決まったツールの名前なら、そのツール。値を登録しないツールと、名前の当たらないものは null */
export const toolNamed = (name: string): RegisteredTool | null =>
  SECRET_TOOLS.find((tool): tool is RegisteredTool => "names" in tool && name.trim() !== "" && tool.names.includes(name.trim())) ?? null;

type NewProps = PaneProps & { restore: Kept | null; onKeep: (kept: Kept) => void; onCreate: CreateSecrets; onEdit: (id: string) => void };

// 登録。名前と値の欄から始め、ツールは任意で選ぶ。選んだツールが登録するものなら欄を、しないものなら行き先を出す
function NewSecret({ restore, onKeep, onCreate, onEdit, ...pane }: NewProps) {
  const [picked, setPicked] = useState<string | null>(restore?.tool ?? null);
  const [picking, setPicking] = useState(false);
  // ツールを選びに行く前の入力。別のツールを選んだら、やめた入力として残す
  const [before, setBefore] = useState<Draft | null>(null);
  const box = usePaneFocus(picking ? "picker" : (picked ?? "form"));
  const tool = SECRET_TOOLS.find(({ id }) => id === picked) ?? null;
  const Heading = headingOf(pane.holder);
  const keep = (draft: Draft) => onKeep({ pane: "new", tool: picked, draft });
  const openPicker = (draft: Draft | null) => {
    setBefore(draft);
    setPicking(true);
  };
  const pick = (id: string) => {
    const next = SECRET_TOOLS.some((one) => one.id === id) ? id : null;
    if (next !== picked && before !== null) keep(before);
    setBefore(null);
    setPicked(next);
    setPicking(false);
  };
  const backToForm = () => {
    setBefore(null);
    setPicking(false);
  };
  const elsewhere = tool !== null && !("names" in tool) ? tool : null;
  const registeredTool = tool !== null && "names" in tool ? tool : null;
  return (
    <div ref={box}>
      {picking ? <ToolPicker Heading={Heading} onPick={pick} onCancel={backToForm} /> : null}
      {elsewhere !== null ? (
        picking ? null : <ToolElsewhere tool={elsewhere} Heading={Heading} onRepick={() => openPicker(null)} onCancel={pane.onCancel} />
      ) : (
        // ツールを選んでいる間も欄は消さず、選ばずに戻れば、そのままの入力で続ける
        <div hidden={picking}>
          <SecretForm
            key={picked ?? "none"}
            {...pane}
            secret={null}
            tool={registeredTool}
            initial={restore?.tool === picked ? restore?.draft : undefined}
            onKeep={keep}
            onSave={onCreate}
            onEdit={onEdit}
            onPickTool={openPicker}
          />
        </div>
      )}
    </div>
  );
}

/** シークレットを渡すプロジェクトの候補を、選ぶチェックボックスで並べる */
export function ProjectChoices({ frame, projects, chosen, onToggle }: { frame: FrameState; projects: readonly string[]; chosen: readonly string[]; onToggle: (id: string, on: boolean) => void }) {
  return (
    <>
      {projects.map((id) => (
        <label key={id}>
          <input type="checkbox" checked={chosen.includes(id)} onChange={(event) => onToggle(id, event.target.checked)} />
          <span>{projectNameOf(frame, id)}</span>
        </label>
      ))}
    </>
  );
}

type FormProps = PaneProps & {
  // 変更するシークレット。登録なら null
  secret: Secret | null;
  // 登録で選んだツール。選んでいないときと変更なら null
  tool: RegisteredTool | null;
  // 開き直す書きかけの入力。新しく開くなら undefined
  initial?: Draft | undefined;
  // 書きかけのまま欄を離れるときに、その入力を渡す。「入力に戻る」で開き直すため
  onKeep: (draft: Draft) => void;
  onSave: CreateSecrets;
  // 登録済みの名前の変更へ移る。変更の欄では渡さない
  onEdit?: (id: string) => void;
  // ツールを選びに行く。書きかけなら、その入力を渡す。変更の欄では渡さない
  onPickTool?: (draft: Draft | null) => void;
};

// 値 1 つの欄。include は登録するかで、まとめて登録するツールでだけ変えられる。done は、この欄から登録し終えたか
type Entry = { name: string; value: string; include: boolean; done: boolean };

const BLANK: Pick<RegisteredTool, "names" | "kind" | "delivery"> = { names: [""], kind: "env", delivery: "always" };
const bytesOf = (value: string) => new TextEncoder().encode(value).length;

function SecretForm({ secret, tool, holder, frame, online, busy, notes, registered, initial, onKeep, onSave, onEdit, onPickTool, onCancel }: FormProps) {
  const { t, locale } = useI18n();
  const first = tool ?? { ...BLANK, ...(secret === null ? {} : { kind: secret.kind, delivery: secret.delivery }) };
  const [entries, setEntries] = useState<readonly Entry[]>(() => initial?.entries ?? first.names.map((name) => ({ name, value: "", include: true, done: false })));
  const [kind, setKind] = useState<Secret["kind"]>(initial?.kind ?? first.kind);
  const [delivery, setDelivery] = useState<Secret["delivery"]>(initial?.delivery ?? first.delivery);
  const [description, setDescription] = useState(initial?.description ?? secret?.description ?? "");
  // 渡す先に選べるプロジェクト。チームの置き場は、そのチームのものだけ
  const projects = [...(frame.projectTeams ?? [])].flatMap(([id, teamId]) => (holder.holder === "team" && teamId !== holder.team_id ? [] : [id]));
  // 登録では、候補が 1 つなら選んでおく。2 つ以上なら選ばせ、前回の選び方は引き継がない。渡す範囲を気づかないうちに広げないため
  const saved = secret?.project_ids ?? (projects.length === 1 ? projects : []);
  const [picked, setPicked] = useState<readonly string[] | null>(initial?.chosen ?? null);
  const chosen = picked ?? saved;
  const mustChoose = secret === null && holder.holder !== "project" && projects.length >= 2;
  // 外れた欄の理由。値の欄ごとに持つ
  const [errors, setErrors] = useState<ReadonlyMap<number, FieldErrors>>(new Map());
  const [more, setMore] = useState(false);
  const groupId = useId();
  const changed =
    entries.some((entry, index) => !entry.done && (entry.name !== first.names[index] || entry.value !== "")) ||
    description !== (secret?.description ?? "") ||
    kind !== first.kind ||
    delivery !== first.delivery ||
    chosen.length !== saved.length ||
    chosen.some((id) => !saved.includes(id));
  useUnsaved(changed);
  const draft = (): Draft | null => (changed ? { entries, kind, delivery, description, chosen } : null);
  // 書きかけのまま離れても、確かめずに離れる。入力は知らせの「入力に戻る」で戻せる
  const leave = (go: () => void) => {
    const kept = draft();
    go();
    if (kept !== null) onKeep(kept);
  };
  const cancel = useCancel({ busy, onCancel: () => leave(onCancel) });
  const takenBy = (entry: Entry) => registered.find((row) => row.name === entry.name.trim());
  // まだ登録していない値。済んだものと登録済みの名前は送らない
  const left = entries.flatMap((entry, index) => (entry.done || !entry.include || takenBy(entry) !== undefined ? [] : [{ entry, index }]));

  const only = entries.length === 1 ? entries[0] : undefined;
  // ツールを選ばずに決まったツールの名前を入れたら、そのツールとして登録し、案内を名前の下に出す
  const named = secret === null && tool === null && only !== undefined ? toolNamed(only.name) : null;
  const toolId = (tool ?? named)?.id;
  // ツールの分からないものは、セッションの AI が使うものを選べるよう、何に使うかを書かせる
  const needsPurpose = secret === null && toolId === undefined;

  const change = (index: number, next: Partial<Entry>) => setEntries((before) => before.map((entry, i) => (i === index ? { ...entry, ...next } : entry)));
  const save = () => {
    const invalid = new Map<number, FieldErrors>();
    const noProject: FieldErrors = mustChoose && chosen.length === 0 ? { project_ids: "screens.secrets.chooseProjects" } : {};
    const noPurpose: FieldErrors = needsPurpose && description.trim() === "" ? { description: "fields.secrets_create.description.required" } : {};
    const items = left.map(({ entry, index }): Sending => {
      const checked = errorsOf(secret === null ? "secrets.create" : "secrets.update", {
        ...holder,
        ...(secret === null ? { name: entry.name.trim(), tool: toolId } : {}),
        kind,
        delivery,
        // 変更で空にしたら、null を送って消す
        description: secret !== null && description.trim() === "" ? null : description.trim(),
        value: entry.value,
        ...(holder.holder === "project" ? {} : { project_ids: [...chosen] }),
      });
      const tooBig: FieldErrors = bytesOf(entry.value) > SECRET_VALUE_MAX_BYTES ? { value: "fields.secrets_create.value.tooLong" } : {};
      const found = { ...checked.errors, ...tooBig, ...noProject, ...noPurpose };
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
  const toggle = (id: string, on: boolean) => setPicked((on ? [...chosen, id] : chosen.filter((other) => other !== id)));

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
          <Button disabled={busy} onClick={() => leave(() => onEdit?.(taken.secret_id))}>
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
          secret={{ sending: busy }}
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
  let title = t("screens.secrets.add");
  if (secret !== null) title = t("screens.secrets.editOf", { name: secret.name });
  else if (tool !== null) title = t("screens.secrets.tools.addOf", { name: t(secretToolKey(tool.id, "name")) });

  const projectsField = (
    <fieldset className="nd-choices" data-part="projects" aria-describedby={shared["project_ids"] === undefined ? undefined : `${groupId}-error`}>
      <legend>{t("fields.secrets_create.project_ids.label")}</legend>
      {projects.length === 0 ? <p className="nd-note">{t("screens.secrets.noCandidates")}</p> : null}
      <ProjectChoices frame={frame} projects={projects} chosen={chosen} onToggle={toggle} />
      <FieldError id={`${groupId}-error`} errorKey={shared["project_ids"]} />
    </fieldset>
  );
  const descriptionField = (
    <TextField label={t(needsPurpose ? "screens.secrets.purpose" : "fields.secrets_create.description.label")} value={description} onChange={setDescription} errorKey={shared["description"]} saved={secret?.description ?? ""} />
  );
  // 既定のまま登録するときに、何がどこへ渡るかを 1 行で見せる
  const summary = [
    t(KIND_KEYS[kind]),
    t(DELIVERY_KEYS[delivery]),
    ...(holder.holder === "project" ? [] : [chosen.length === 0 ? t("screens.secrets.noProjects") : t("screens.secrets.projects", { names: chosen.map((id) => projectNameOf(frame, id)).join("・") })]),
  ].join("・");
  // 下に畳んだ欄に理由が出たら、開いて見せる
  const opened = more || ["kind", "delivery", ...(needsPurpose ? [] : ["description"]), ...(mustChoose ? [] : ["project_ids"])].some((key) => shared[key] !== undefined);

  return (
    <div ref={cancel.box} data-part="secret-form">
      <Heading tabIndex={-1} data-pane-title="">
        {title}
      </Heading>
      {tool === null ? null : <ToolGuide tool={tool} />}
      {only !== undefined ? (
        <>
          {secret === null ? nameField(only, 0) : null}
          {named === null ? null : <ToolGuide tool={named} />}
          {needsPurpose ? descriptionField : null}
          {valueField(only, 0)}
        </>
      ) : (
        entries.map((entry, index) => (
          <fieldset key={first.names[index]} className="nd-secret-entry" data-entry={first.names[index]}>
            <legend>
              <code>{first.names[index]}</code>
            </legend>
            {entry.done ? (
              <StatusBadge tone="done" labelKey="screens.secrets.tools.entryDone" />
            ) : (
              <>
                <label>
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
        ))
      )}
      {mustChoose ? projectsField : null}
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
      <p className="nd-note" data-part="defaults">
        {summary}
      </p>
      {secret === null ? <p className="nd-note">{t("screens.secrets.nameNote")}</p> : null}
      <p className="nd-note">{t(kind === "env" ? "screens.secrets.envNote" : "screens.secrets.fileNote")}</p>
      {secret !== null ? <p className="nd-note">{t(secret.has_value ? "screens.secrets.keepNote" : "screens.secrets.noValue")}</p> : holder.holder === "project" ? <p className="nd-note">{t("screens.secrets.emptyNote")}</p> : null}
      <details open={opened} onToggle={(event) => setMore(event.currentTarget.open)} data-part="secret-more">
        <summary>{t(holder.holder === "project" ? "screens.secrets.moreProject" : "screens.secrets.more")}</summary>
        {kindField}
        <SelectField
          label={t("fields.secrets_create.delivery.label")}
          value={delivery}
          options={(["always", "ask"] as const).map((d) => ({ value: d, label: t(DELIVERY_KEYS[d]) }))}
          onChange={(next) => setDelivery(next as Secret["delivery"])}
        />
        <p className="nd-note">{t("screens.secrets.deliveryNote")}</p>
        {holder.holder === "project" || mustChoose ? null : projectsField}
        {needsPurpose ? null : descriptionField}
        {onPickTool === undefined ? null : (
          <p>
            <Button disabled={busy} onClick={() => onPickTool(draft())}>
              {t(tool === null ? "screens.secrets.tools.pick" : "screens.secrets.tools.repick")}
            </Button>
          </p>
        )}
      </details>
    </div>
  );
}
