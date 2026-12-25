import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { type RegisteredTool, SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import { type ReactNode, useEffect, useId, useState } from "react";
import type { FrameState, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey, secretToolKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { FieldError, TextField } from "../ui/text-field.tsx";
import { bytesOf, candidatesOf, DELIVERY_KEYS, headingOf, KIND_KEYS, type OpenField, type Secret, SecretDetail, type SecretHolder, SecretRow, ValueSize } from "./secret-detail.tsx";
import { ToolElsewhere, ToolGuide, ToolPicker } from "./secret-tools.tsx";
import { useCancel, usePaneFocus } from "./settings/settings-pane.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { type ReadSpec, rowsOf as itemsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, errorsOf, KeptNote, ListState, rowsOf, WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";

// シークレットの一覧・登録・削除（docs/nd-factory/detail/secrets.md の「フロント」）。行の詳細と 1 つずつの変更は secret-detail.tsx が持つ。設定の「アカウント」「チーム」とプロジェクトの設定が、
// それぞれの置き場を渡して使う。値は書くだけで、読む操作が無い。書いた値は欄の状態にだけ持ち、端末に残さない

type SecretRoute = "R9" | "R14" | "R28";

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
// やめた登録の欄と、その入力。知らせの「入力に戻る」で、同じ欄を同じ入力で開き直す。tool は選んでいたツール
type Kept = { tool: string | null; draft: Draft };
// やめた詳細の欄と、その入力
type KeptField = { secretId: string; field: OpenField };

/** 開く欄。secretId があればその値の欄、無ければ登録の欄 */
export type SecretAsk = { readonly secretId: string | null };

type Props<R extends SecretRoute> = {
  client: RouteClient<R>;
  io: ScreenIo;
  frame: FrameState;
  holder: SecretHolder;
  // 登録・変更・削除を出すか。チームとプロジェクトは持ち主だけ
  editable: boolean;
  returnTo: string;
  // 読めた一覧を設定の項目の行へ返す。読めていなければ null
  onList?: (list: readonly Secret[] | null) => void;
  // 項目の行と足りないものの欄が、外から開くよう頼む欄。同じものを 2 度は開かない
  ask?: SecretAsk | null;
};

export function SecretList<R extends SecretRoute>({ client, io, frame, holder, editable, returnTo, onList, ask = null }: Props<R>) {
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
  const { reload } = read;
  // つながらないまま開いたら、つながったときに読む
  const unreadOffline = online && read.kind === "offline";
  useEffect(() => {
    if (unreadOffline) reload();
  }, [unreadOffline, reload]);
  // 開いた後に切れたら、読めている一覧は出したままにする
  const rows = read.kind === "offline" && read.value !== null ? read.value : rowsOf(read);
  const list = Array.isArray(rows) ? rows : null;
  // 一覧は描くたびに作り直されることがあるので、中身が変わったときだけ返す。値は一覧に入っていない
  const listed = JSON.stringify(list);
  useEffect(() => onList?.(list), [listed, onList]);
  const save = useInstantSave<Secret, R>(client, io, {
    returnTo,
    routeProjectId: holder.holder === "project" ? holder.project_id : null,
    read,
    stateOf: (id) => list?.find((secret) => secret.secret_id === id),
    versionOf: (secret) => secret.version,
    confirmed: (item) => item as Secret,
    rejectedKey,
  });

  // 登録の欄を開いているか
  const [adding, setAdding] = useState(false);
  // 詳細を開いている行と、その中で開いている欄。欄は値を含むので、ページの状態にだけ持つ
  const [openId, setOpenId] = useState<string | null>(null);
  const [field, setField] = useState<OpenField | null>(null);
  const [deleting, setDeleting] = useState<Secret | null>(null);
  const [anew, setAnew] = useState(false);
  // 最後に押した操作。結果が分からないときに、同じ中身を新しく送る。値を含むので、確定するか欄を閉じたら捨てる
  const [last, setLast] = useState<{ go: (send: Send) => void } | null>(null);
  // やめた入力と、開き直している入力。どちらも値を含むので、ページの状態にだけ持つ
  const [kept, setKept] = useState<Kept | null>(null);
  const [restoring, setRestoring] = useState<Kept | null>(null);
  const [keptField, setKeptField] = useState<KeptField | null>(null);
  const open = editable && adding;
  const box = usePaneFocus(open ? "new" : null);
  // 次に描いたらフォーカスを移す所。lost は、押した所が消えてフォーカスを失ったときだけ移す
  const [focusAt, setFocusAt] = useState<{ at: string; lost: boolean } | null>(null);
  useEffect(() => {
    if (focusAt === null) return;
    setFocusAt(null);
    if (!focusAt.lost || document.activeElement === null || document.activeElement === document.body) box.current?.querySelector<HTMLElement>(focusAt.at)?.focus();
  }, [focusAt, box]);
  const FIELD = "[data-save-field] input, [data-save-field] textarea";

  // 書きかけの詳細の欄を閉じ、入力を残す。何も変えていなければ残さない
  const leaveField = () => {
    if (field === null || openId === null) return;
    const secret = list?.find((one) => one.secret_id === openId);
    const first = field.part === "value" ? "" : (secret?.description ?? "");
    if (field.text !== first && field.text !== "") setKeptField({ secretId: openId, field });
    setField(null);
  };
  const close = () => {
    setAdding(false);
    setLast(null);
    setRestoring(null);
  };
  const openNew = () => {
    leaveField();
    setOpenId(null);
    save.clear();
    action.setNote(null);
    setKept(null);
    setRestoring(null);
    setAdding(true);
  };
  const openRow = (id: string | null, next: OpenField | null = null) => {
    leaveField();
    save.clear();
    action.setNote(null);
    setOpenId(id);
    if (id !== null && next !== null) openField(id, next);
  };
  const openField = (id: string, next: OpenField) => {
    setField(next);
    // 同じ欄を開いたら、前にやめた入力は要らない。ほかの欄の入力は残す
    setKeptField((now) => (now?.secretId === id && now.field.part === next.part ? null : now));
    setFocusAt({ at: FIELD, lost: false });
  };
  const replace = (secret: Secret) => openRow(secret.secret_id, { part: "value", text: "", kind: secret.kind });
  useEffect(() => {
    if (ask === null) return;
    const secret = list?.find((one) => one.secret_id === ask.secretId);
    if (secret === undefined) openNew();
    else replace(secret);
    // 頼まれたときの 1 回だけ開く。一覧を読み直しても開き直さない
  }, [ask]);
  const restore = () => {
    if (kept === null) return;
    action.setNote(null);
    setRestoring(kept);
    setKept(null);
    setAdding(true);
  };
  const press = (go: (send: Send) => void) => {
    setLast({ go });
    go(action.run);
  };
  const remove = () => {
    if (deleting === null) return;
    const { secret_id, version } = deleting;
    setDeleting(null);
    const removed = () => {
      setLast(null);
      setField(null);
      setOpenId(null);
      setFocusAt({ at: '[data-opens="new"]', lost: true });
    };
    press((send) => send("secrets.delete", undefined, { ids: { ...holder, secret_id }, check: { version } }, "screens.secrets.deleted", removed));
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

  const notes = last === null ? <ActionNotes action={action} online={online} /> : <WriteNotes action={action} online={online} onAnew={() => setAnew(true)} />;
  const lead = (
    <>
      <p className="nd-note">{t("screens.secrets.nextStart")}</p>
      <p className="nd-note">{t("screens.secrets.risk")}</p>
    </>
  );
  const keptNote = keptField === null ? null : <KeptNote onRestore={() => openRow(keptField.secretId, keptField.field)} />;
  const rowOf = (read: Secret) => {
    const id = read.secret_id;
    // 送っている変更を重ねて出す
    const secret = save.shown(id) ?? read;
    return (
      <SecretRow key={id} {...{ secret, holder, frame, editable, online }} open={openId === id} onToggle={() => openRow(openId === id ? null : id)} onReplace={() => replace(secret)}>
        <SecretDetail
          {...{ secret, holder, frame, editable, online, save, field }}
          onOpen={(next) => openField(id, next)}
          onField={setField}
          onCancel={() => {
            leaveField();
            save.clear();
            if (field !== null) setFocusAt({ at: `[data-edit="${field.part}"]`, lost: true });
          }}
          kept={keptField?.secretId === id ? { part: keptField.field.part, note: keptNote } : null}
          onSaved={(part) => {
            // 保存の間に閉じたか、ほかの欄を開いていれば、そのままにする
            setField((now) => (now?.part === part ? null : now));
            setFocusAt({ at: `[data-edit="${part}"]`, lost: true });
          }}
          onDelete={() => setDeleting(secret)}
          deleting={action.busy}
        />
      </SecretRow>
    );
  };
  // 閉じた後か、行が消えた後に、保存できなかったと分かったもの
  const failed = save.note?.alert === true && (openId !== save.note.target || list?.every((secret) => secret.secret_id !== openId) === true) ? save.note : null;
  let body;
  if (open) {
    body = (
      <NewSecret
        {...{ holder, frame, online, notes }}
        busy={action.busy}
        onCancel={close}
        restore={restoring}
        registered={list ?? []}
        onKeep={(next) => setKept(next)}
        onCreate={create}
        onReplace={(secret) => {
          close();
          replace(secret);
        }}
      />
    );
  } else {
    body = (
      <>
        {notes}
        {kept === null ? null : <KeptNote onRestore={restore} />}
        {keptField === null || keptField.secretId === openId ? null : keptNote}
        {failed === null ? null : <SaveResult save={save} target={failed.target} part={failed.part} online={online} name={list?.find((secret) => secret.secret_id === failed.target)?.name ?? t("settings.secrets.title")} />}
        {editable ? null : <p className="nd-note">{t("screens.secrets.detail.member")}</p>}
        {!online && list !== null ? (
          <p className="nd-note" role="status" data-part="lost">
            {t("screens.secrets.detail.lost")}
          </p>
        ) : null}
        {list === null && read.kind === "offline" ? (
          <p className="nd-note">{t("state.offlineNotCached")}</p>
        ) : (
          <ListState rows={rows} emptyKey="screens.secrets.empty" unreadKey="screens.secrets.unread">
            {list?.map(rowOf)}
          </ListState>
        )}
        {rows === "unread" && read.kind !== "offline" ? <Button onClick={read.reload}>{t("common.retry")}</Button> : null}
        {editable && list !== null ? (
          <p>
            <Button needsConnection={!online} disabled={action.busy} data-opens="new" onClick={openNew}>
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
  // 同じ置き場に登録済みのもの
  registered: readonly Secret[];
  onCancel: () => void;
};

/** 名前が決まったツールの名前なら、そのツール。値を登録しないツールと、名前の当たらないものは null */
export const toolNamed = (name: string): RegisteredTool | null =>
  SECRET_TOOLS.find((tool): tool is RegisteredTool => "names" in tool && name.trim() !== "" && tool.names.includes(name.trim())) ?? null;

type NewProps = PaneProps & { restore: Kept | null; onKeep: (kept: Kept) => void; onCreate: CreateSecrets; onReplace: (secret: Secret) => void };

// 登録。名前と値の欄から始め、ツールは任意で選ぶ。選んだツールが登録するものなら欄を、しないものなら行き先を出す
function NewSecret({ restore, onKeep, onCreate, onReplace, ...pane }: NewProps) {
  const [picked, setPicked] = useState<string | null>(restore?.tool ?? null);
  const [picking, setPicking] = useState(false);
  // ツールを選びに行く前の入力。別のツールを選んだら、やめた入力として残す
  const [before, setBefore] = useState<Draft | null>(null);
  const box = usePaneFocus(picking ? "picker" : (picked ?? "form"));
  const tool = SECRET_TOOLS.find(({ id }) => id === picked) ?? null;
  const Heading = headingOf(pane.holder);
  const keep = (draft: Draft) => onKeep({ tool: picked, draft });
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
            tool={registeredTool}
            initial={restore?.tool === picked ? restore?.draft : undefined}
            onKeep={keep}
            onSave={onCreate}
            onReplace={onReplace}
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
  // 選んだツール。選んでいなければ null
  tool: RegisteredTool | null;
  // 開き直す書きかけの入力。新しく開くなら undefined
  initial?: Draft | undefined;
  // 書きかけのまま欄を離れるときに、その入力を渡す。「入力に戻る」で開き直すため
  onKeep: (draft: Draft) => void;
  onSave: CreateSecrets;
  // 登録済みの名前の、値の入れ替えへ移る
  onReplace: (secret: Secret) => void;
  // ツールを選びに行く。書きかけなら、その入力を渡す
  onPickTool: (draft: Draft | null) => void;
};

// 値 1 つの欄。include は登録するかで、まとめて登録するツールでだけ変えられる。done は、この欄から登録し終えたか
type Entry = { name: string; value: string; include: boolean; done: boolean };

const BLANK: Pick<RegisteredTool, "names" | "kind" | "delivery"> = { names: [""], kind: "env", delivery: "always" };

function SecretForm({ tool, holder, frame, online, busy, notes, registered, initial, onKeep, onSave, onReplace, onPickTool, onCancel }: FormProps) {
  const { t } = useI18n();
  const first = tool ?? BLANK;
  const [entries, setEntries] = useState<readonly Entry[]>(() => initial?.entries ?? first.names.map((name) => ({ name, value: "", include: true, done: false })));
  const [kind, setKind] = useState<Secret["kind"]>(initial?.kind ?? first.kind);
  const [delivery, setDelivery] = useState<Secret["delivery"]>(initial?.delivery ?? first.delivery);
  const [description, setDescription] = useState(initial?.description ?? "");
  const projects = candidatesOf(frame, holder);
  // 候補が 1 つなら選んでおく。2 つ以上なら選ばせ、前回の選び方は引き継がない。渡す範囲を気づかないうちに広げないため
  const saved = projects.length === 1 ? projects : [];
  const [picked, setPicked] = useState<readonly string[] | null>(initial?.chosen ?? null);
  const chosen = picked ?? saved;
  const mustChoose = holder.holder !== "project" && projects.length >= 2;
  // 外れた欄の理由。値の欄ごとに持つ
  const [errors, setErrors] = useState<ReadonlyMap<number, FieldErrors>>(new Map());
  const [more, setMore] = useState(false);
  const groupId = useId();
  const changed =
    entries.some((entry, index) => !entry.done && (entry.name !== first.names[index] || entry.value !== "")) ||
    description !== "" ||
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
  const named = tool === null && only !== undefined ? toolNamed(only.name) : null;
  const toolId = (tool ?? named)?.id;
  // ツールの分からないものは、セッションの AI が使うものを選べるよう、何に使うかを書かせる
  const needsPurpose = toolId === undefined;

  const change = (index: number, next: Partial<Entry>) => setEntries((before) => before.map((entry, i) => (i === index ? { ...entry, ...next } : entry)));
  const save = () => {
    const invalid = new Map<number, FieldErrors>();
    const noProject: FieldErrors = mustChoose && chosen.length === 0 ? { project_ids: "screens.secrets.chooseProjects" } : {};
    const noPurpose: FieldErrors = needsPurpose && description.trim() === "" ? { description: "fields.secrets_create.description.required" } : {};
    const items = left.map(({ entry, index }): Sending => {
      const checked = errorsOf("secrets.create", {
        ...holder,
        name: entry.name.trim(),
        tool: toolId,
        kind,
        delivery,
        description: description.trim(),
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
  // 値の欄。登録済みの名前なら、値を書かせずに、その行の値の入れ替えへ案内する
  const valueField = (entry: Entry, index: number) => {
    const taken = takenBy(entry);
    if (taken !== undefined) {
      return (
        <div data-part="taken">
          <p role="status">{t("screens.secrets.tools.taken", { name: taken.name })}</p>
          <Button disabled={busy} onClick={() => leave(() => onReplace(taken))}>
            {t(taken.has_value ? "screens.secrets.detail.replaceOf" : "screens.secrets.detail.putOf", { name: taken.name })}
          </Button>
        </div>
      );
    }
    return (
      <>
        <TextField
          label={t("fields.secrets_create.value.label")}
          value={entry.value}
          onChange={(value) => change(index, { value })}
          errorKey={errors.get(index)?.["value"]}
          secret={{ sending: busy }}
          multiline={kind === "file"}
        />
        <ValueSize kind={kind} value={entry.value} />
      </>
    );
  };
  const title = tool === null ? t("screens.secrets.add") : t("screens.secrets.tools.addOf", { name: t(secretToolKey(tool.id, "name")) });

  const projectsField = (
    <fieldset className="nd-choices" data-part="projects" aria-describedby={shared["project_ids"] === undefined ? undefined : `${groupId}-error`}>
      <legend>{t("fields.secrets_create.project_ids.label")}</legend>
      {projects.length === 0 ? <p className="nd-note">{t("screens.secrets.noCandidates")}</p> : null}
      <ProjectChoices frame={frame} projects={projects} chosen={chosen} onToggle={toggle} />
      <FieldError id={`${groupId}-error`} errorKey={shared["project_ids"]} />
    </fieldset>
  );
  const descriptionField = (
    <TextField label={t(needsPurpose ? "screens.secrets.purpose" : "fields.secrets_create.description.label")} value={description} onChange={setDescription} errorKey={shared["description"]} saved="" />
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
          {nameField(only, 0)}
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
          {t("screens.secrets.create")}
        </Button>
        <Button disabled={busy} onClick={cancel.request}>
          {t("common.cancel")}
        </Button>
      </div>
      <p className="nd-note" data-part="defaults">
        {summary}
      </p>
      <p className="nd-note">{t("screens.secrets.nameNote")}</p>
      <p className="nd-note">{t(kind === "env" ? "screens.secrets.envNote" : "screens.secrets.fileNote")}</p>
      {holder.holder === "project" ? <p className="nd-note">{t("screens.secrets.emptyNote")}</p> : null}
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
        <p>
          <Button disabled={busy} onClick={() => onPickTool(draft())}>
            {t(tool === null ? "screens.secrets.tools.pick" : "screens.secrets.tools.repick")}
          </Button>
        </p>
      </details>
    </div>
  );
}
