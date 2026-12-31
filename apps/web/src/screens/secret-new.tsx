import { secretShapeIn } from "@nd-factory/contracts/secret-shapes";
import { type RegisteredTool, SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import type { FrameState } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { StatusBadge } from "../ui/status-badge.tsx";
import { FieldError, TextField } from "../ui/text-field.tsx";
import { candidatesOf, DELIVERY_KEYS, headingOf, KIND_KEYS, PassingFields, ProjectChoices, type Secret, type SecretHolder, SsoField, ssoErrors, type SsoValues, takesSso, tooLongValue, toolNamed, ValueField } from "./secret-parts.tsx";
import { ToolElsewhere, ToolGuide, ToolPicker, toolsFound } from "./secret-tools.tsx";
import { useCancel, usePaneFocus } from "./settings/settings-pane.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { errorsOf } from "./shared/settings-parts.tsx";

// シークレットの登録（docs/nd-factory/secrets-page.md の「登録する」）。ツールを選ぶ所と、値を入れる所の 2 段で、一覧に無いものは
// 検索のすぐ下の自由入力の欄で受ける。値は欄の状態にだけ持ち、端末に残さない

/** 送る 1 件。index は欄の中の何番目の値か */
type Sending = { index: number; values: Record<string, unknown> };
/** onDone は、1 件が確定するたびに呼ぶ */
export type CreateSecrets = (items: readonly Sending[], onDone: (index: number) => void) => void;

// 値 1 つの欄。name は書き換えた名前で、書き換えていなければ null。include は登録するか、done はこの欄から登録し終えたか。
// sso は AWS の開始 URL とリージョンで、paste はその代わりに設定ファイルを value で受けるか
type Entry = { name: string | null; value: string; sso: SsoValues; paste: boolean; include: boolean; done: boolean };
const NO_SSO: SsoValues = { start_url: "", region: "" };
const noSso = ({ start_url, region }: SsoValues) => start_url === "" && region === "";
type Draft = { entries: readonly Entry[]; kind: Secret["kind"]; delivery: Secret["delivery"]; description: string; chosen: readonly string[] };
/** やめた登録の入力。値を含むので、ページの状態にだけ持つ。tool は選んでいたツールで、自由入力なら null */
export type KeptNew = { tool: string | null; draft: Draft };

type PaneProps = {
  holder: SecretHolder;
  frame: FrameState;
  online: boolean;
  busy: boolean;
  /** 送った結果。ボタンのすぐ上に出す */
  notes: ReactNode;
  /** 値の扱いの注意。ボタンの前に出す */
  lead: ReactNode;
  /** 同じ置き場に登録済みのもの */
  registered: readonly Secret[];
  /** 登録を入れるアカウントグループの名前。1 つだけの人には無い */
  groupName: string | undefined;
  onCreate: CreateSecrets;
};

type NewProps = PaneProps & {
  restore: KeptNew | null;
  onKeep: (kept: KeptNew) => void;
  /** やめた入力に戻る案内 */
  kept: ReactNode;
  onCancel: () => void;
  /** 登録済みの名前の、値の入れ替えへ移る */
  onReplace: (secret: Secret) => void;
};

/** 検索に入れた語を、名前に使える形（大文字・数字・_）に直す */
function nameFrom(query: string): string {
  return query
    .normalize("NFKC")
    .toUpperCase()
    .replace(/^[^A-Z_]+|[^A-Z0-9_]+$/g, "")
    .replace(/[^A-Z0-9_]+/g, "_");
}

export function NewSecret({ restore, onKeep, kept, onCancel, onReplace, ...pane }: NewProps) {
  const { t, locale } = useI18n();
  const [picked, setPicked] = useState<string | null>(restore?.tool ?? null);
  const [query, setQuery] = useState("");
  // 「その他」を選んだか。検索に当たるツールが無いときも、選ばずに自由入力の欄を出す
  const [other, setOther] = useState(restore !== null && restore.tool === null);
  const free = other || toolsFound(query).length === 0;
  // 一度出した自由入力の欄は、検索し直しても消さずに隠す。書いた値を黙って捨てないため
  const [began, setBegan] = useState(free);
  if (free && !began) setBegan(true);
  // 開いている欄の、書きかけの入力。離れるときに読む
  const latest = useRef<Draft | null>(null);
  const focused = usePaneFocus(picked ?? "picker");
  const freeForm = useRef<HTMLDivElement>(null);
  const Heading = headingOf(pane.holder);
  const tool = SECRET_TOOLS.find(({ id }) => id === picked) ?? null;

  // 書きかけのまま離れても、確かめずに離れる。入力は知らせの「入力に戻る」で戻せる
  const leave = (go: () => void) => {
    const draft = latest.current;
    go();
    if (draft !== null) onKeep({ tool: picked, draft });
  };
  const cancel = useCancel({ busy: pane.busy, onCancel: () => leave(onCancel) });
  const repick = () =>
    leave(() => {
      setPicked(null);
      setQuery("");
      setOther(false);
      setBegan(false);
    });
  // 「その他」を選んだら、書き始める名前へ移る。一覧と一緒に、押した行が消えるため
  useEffect(() => {
    if (other) freeForm.current?.querySelector("input")?.focus();
  }, [other]);

  const form = (of: RegisteredTool | null) => (
    <RegisterForm
      key={of?.id ?? "free"}
      {...pane}
      tool={of}
      typed={nameFrom(query)}
      initial={restore !== null && restore.tool === (of?.id ?? null) ? restore.draft : undefined}
      latest={latest}
      onCancel={cancel.request}
      onReplace={(secret) => leave(() => onReplace(secret))}
    />
  );
  const again = (
    <p>
      <Button disabled={pane.busy} onClick={repick}>
        {t("screens.secrets.tools.repick")}
      </Button>
    </p>
  );
  let body;
  if (tool === null) {
    body = (
      <>
        <Heading tabIndex={-1} data-pane-title="">
          {t("screens.secrets.add")}
        </Heading>
        {kept}
        <ToolPicker
          query={query}
          onQuery={(next) => {
            setQuery(next);
            setOther(false);
          }}
          onPick={({ id }) => leave(() => setPicked(id))}
          onOther={() => setOther(true)}
          listed={!free}
        />
        {other ? again : null}
        {began ? (
          <div ref={freeForm} hidden={!free}>
            {form(null)}
          </div>
        ) : null}
        {free ? null : (
          <div className="nd-pane-actions">
            <Button onClick={cancel.request}>{t("common.cancel")}</Button>
          </div>
        )}
      </>
    );
  } else if (!("names" in tool)) {
    body = <ToolElsewhere tool={tool} Heading={Heading} onRepick={repick} onCancel={cancel.request} />;
  } else {
    body = (
      <>
        <Heading tabIndex={-1} data-pane-title="">
          {t("screens.secrets.tools.addOf", { name: tool.name[locale] })}
        </Heading>
        {again}
        <ToolGuide tool={tool} />
        {form(tool)}
      </>
    );
  }
  return (
    <div ref={focused}>
      <div ref={cancel.box}>{body}</div>
    </div>
  );
}

type FormProps = PaneProps & {
  // 選んだツール。自由入力なら null
  tool: RegisteredTool | null;
  // 検索に入れた語から作った名前。名前を書き換えるまで、自由入力の名前にする
  typed: string;
  // 開き直す書きかけの入力。新しく開くなら undefined
  initial: Draft | undefined;
  latest: RefObject<Draft | null>;
  onCancel: () => void;
  onReplace: (secret: Secret) => void;
};

// 値 1 つの欄と、その番号・今の名前。taken は、同じ名前の登録済みのもの
type EntryRow = { entry: Entry; index: number; name: string; taken: Secret | undefined };

/** 欄の初めの値と、書きかけの入力。書きかけは、離れるときに読めるよう latest に写す */
function useRegisterDraft({ tool, typed, holder, frame, registered, initial, latest }: Pick<FormProps, "tool" | "typed" | "holder" | "frame" | "registered" | "initial" | "latest">) {
  const { locale } = useI18n();
  const first = { names: tool?.names ?? [typed], kind: tool?.kind ?? ("env" as const), delivery: tool?.delivery ?? ("always" as const), description: tool?.description[locale] ?? "" };
  const [entries, setEntries] = useState<readonly Entry[]>(() => initial?.entries ?? first.names.map(() => ({ name: null, value: "", sso: NO_SSO, paste: false, include: true, done: false })));
  const [kind, setKind] = useState<Secret["kind"]>(initial?.kind ?? first.kind);
  const [delivery, setDelivery] = useState<Secret["delivery"]>(initial?.delivery ?? first.delivery);
  const [description, setDescription] = useState(initial?.description ?? first.description);
  const projects = candidatesOf(frame, holder);
  // 候補が 1 つなら選んでおく。2 つ以上なら選ばせ、前回の選び方は引き継がない。渡す範囲を気づかないうちに広げないため
  const alone = projects.length === 1 ? projects : [];
  const [picked, setPicked] = useState<readonly string[] | null>(initial?.chosen ?? null);
  const chosen = picked ?? alone;
  const rows = entries.map((entry, index): EntryRow => {
    const name = entry.name ?? first.names[index]!;
    return { entry, index, name, taken: registered.find((row) => row.name === name.trim()) };
  });
  const changed =
    entries.some((entry) => !entry.done && (entry.name !== null || entry.value !== "" || !noSso(entry.sso) || !entry.include)) ||
    description !== first.description ||
    kind !== first.kind ||
    delivery !== first.delivery ||
    chosen.length !== alone.length;
  useUnsaved(changed);
  useEffect(() => {
    // 検索から引き継いだ名前も、開き直したときに残す
    latest.current = changed ? { entries: rows.map(({ entry, name }) => (tool === null ? { ...entry, name } : entry)), kind, delivery, description, chosen } : null;
    return () => {
      latest.current = null;
    };
  });
  return {
    first,
    rows,
    kind,
    setKind,
    delivery,
    setDelivery,
    description,
    setDescription,
    projects,
    chosen,
    change: (index: number, next: Partial<Entry>) => setEntries((before) => before.map((entry, i) => (i === index ? { ...entry, ...next } : entry))),
    toggle: (id: string, on: boolean) => setPicked(on ? [...chosen, id] : chosen.filter((other) => other !== id)),
  };
}
type RegisterDraft = ReturnType<typeof useRegisterDraft>;

const bySso = ({ entry, name }: EntryRow, kind: Secret["kind"]) => takesSso(name.trim(), kind) && !entry.paste;

// 送る値。2 つとも空なら、ほかの値と同じく空とする
function valueOf(row: EntryRow, kind: Secret["kind"]): string | SsoValues {
  if (!bySso(row, kind)) return row.entry.value;
  const { start_url, region } = row.entry.sso;
  const sso = { start_url: start_url.trim(), region: region.trim() };
  return noSso(sso) ? "" : sso;
}

/** 用途と渡すプロジェクトの、外れた理由 */
function sharedErrors({ description, projects, chosen }: RegisterDraft, free: boolean, inProject: boolean): FieldErrors {
  return {
    ...(!inProject && projects.length >= 2 && chosen.length === 0 ? { project_ids: "screens.secrets.chooseProjects" } : {}),
    ...(free && description.trim() === "" ? { description: "fields.secrets_create.description.required" } : {}),
    ...(secretShapeIn(description) === null ? {} : { description: "errors.reason.description_looks_secret" }),
  };
}

/** まだ登録していない値 left から、送るものと、外れた欄の理由（値の番号ごと）を作る */
function checkRows(left: readonly EntryRow[], draft: RegisterDraft, { holder, free, toolId }: { holder: SecretHolder; free: boolean; toolId: string | undefined }) {
  const { kind, delivery, description, chosen } = draft;
  const inProject = holder.holder === "project";
  const written = left.filter((row) => valueOf(row, kind) !== "");
  // 値の空のものは、プロジェクトの置き場でだけ、必要な名前として登録する。ほかの置き場で 1 つも値が無ければ、最初の欄に理由を出す
  const sent = inProject ? left : written.length > 0 ? written : left.slice(0, 1);
  const more = sharedErrors(draft, free, inProject);
  const invalid = new Map<number, FieldErrors>();
  const items = sent.map((row): Sending => {
    const value = valueOf(row, kind);
    const sso = typeof value === "string" ? NO_SSO : value;
    const checked = errorsOf("secrets.create", {
      ...holder,
      name: row.name.trim(),
      tool: toolId,
      kind,
      delivery,
      description: description.trim(),
      value,
      ...(inProject ? {} : { project_ids: [...chosen] }),
    });
    const found = { ...checked.errors, ...(typeof value === "string" ? tooLongValue(value) : {}), ...(bySso(row, kind) && !(inProject && value === "") ? ssoErrors(sso) : {}), ...more };
    if (Object.keys(found).length > 0) invalid.set(row.index, found);
    return { index: row.index, values: checked.values };
  });
  return { items, invalid };
}

function useValueLabel(tool: RegisteredTool | null) {
  const { t, locale } = useI18n();
  return (index: number) => tool?.labels[index]?.[locale] ?? t("fields.secrets_create.value.label");
}

type RowProps = { row: EntryRow; tool: RegisteredTool | null; draft: RegisterDraft; errors: FieldErrors | undefined };

function NameField({ row: { index, name }, tool, draft, errors }: RowProps) {
  const { t } = useI18n();
  const labelOf = useValueLabel(tool);
  return (
    <TextField
      label={draft.rows.length === 1 ? t("fields.secrets_create.name.label") : t("screens.secrets.tools.nameOf", { label: labelOf(index) })}
      value={name}
      onChange={(next) => draft.change(index, { name: next })}
      errorKey={errors?.["name"]}
    />
  );
}

// 値を入力する欄。AWS は開始 URL とリージョンの 2 つを先に出し、設定ファイルを貼る欄へは、その後ろのボタンで替える
function ValueInputs({ row: { entry, index, name }, tool, draft: { kind, change }, errors = {}, busy }: RowProps & { busy: boolean }) {
  const { t } = useI18n();
  const labelOf = useValueLabel(tool);
  const pasted = <ValueField label={labelOf(index)} kind={kind} value={entry.value} onChange={(value) => change(index, { value })} errorKey={errors["value"]} busy={busy} />;
  if (!takesSso(name.trim(), kind)) return pasted;
  const ssoField = (of: keyof SsoValues) => <SsoField of={of} value={entry.sso[of]} onChange={(text) => change(index, { sso: { ...entry.sso, [of]: text } })} errors={errors} busy={busy} />;
  return (
    <>
      {entry.paste ? (
        <>
          {pasted}
          <p className="nd-note">{t("screens.secrets.sso.pasteNote")}</p>
        </>
      ) : (
        <>
          {ssoField("start_url")}
          {ssoField("region")}
        </>
      )}
      <p>
        <Button disabled={busy} onClick={() => change(index, { paste: !entry.paste })}>
          {t(entry.paste ? "screens.secrets.sso.byValues" : "screens.secrets.sso.paste")}
        </Button>
      </p>
    </>
  );
}

// 値の欄。登録済みの名前なら、値を書かせずに、その行の値の入れ替えへ案内する。choosable は、登録するかを値ごとに選ばせるか
function EntryField({ choosable, onReplace, ...rest }: RowProps & { busy: boolean; choosable: boolean; onReplace: (secret: Secret) => void }) {
  const { t } = useI18n();
  const { row: { entry, index, name, taken }, draft, busy } = rest;
  if (entry.done) return <StatusBadge tone="done" labelKey="screens.secrets.tools.entryDone" />;
  if (taken !== undefined) {
    return (
      <div data-part="taken">
        {/* 渡されたものの値は、ここからは変えられない */}
        <p role="status">{taken.received === true ? t(reasonKey("received_secret")) : t("screens.secrets.tools.taken", { name: taken.name })}</p>
        {taken.received === true ? null : (
          <Button disabled={busy} onClick={() => onReplace(taken)}>
            {t(taken.has_value ? "screens.secrets.detail.replaceOf" : "screens.secrets.detail.putOf", { name: taken.name })}
          </Button>
        )}
      </div>
    );
  }
  return (
    <>
      {choosable ? (
        <label>
          <input type="checkbox" checked={entry.include} onChange={(event) => draft.change(index, { include: event.target.checked, value: "" })} />
          <span>{t("screens.secrets.tools.include", { name })}</span>
        </label>
      ) : null}
      {entry.include ? <ValueInputs {...rest} /> : null}
    </>
  );
}

function PurposeField({ free, draft, errorKey }: { free: boolean; draft: RegisterDraft; errorKey: FieldErrors[string] | undefined }) {
  const { t } = useI18n();
  return (
    <>
      <TextField label={t(free ? "screens.secrets.purpose" : "fields.secrets_create.description.label")} value={draft.description} onChange={draft.setDescription} errorKey={errorKey} saved={draft.first.description} />
      <p className="nd-note">{t(free ? "screens.secrets.tools.purposeExample" : "screens.secrets.tools.purposeEffect")}</p>
    </>
  );
}

function ProjectsField({ frame, draft: { projects, chosen, toggle }, errorKey }: { frame: FrameState; draft: RegisterDraft; errorKey: FieldErrors[string] | undefined }) {
  const { t } = useI18n();
  const errorId = `${useId()}-error`;
  return (
    <fieldset className="nd-choices" data-part="projects" aria-describedby={errorKey === undefined ? undefined : errorId}>
      <legend>{t("fields.secrets_create.project_ids.label")}</legend>
      {projects.length === 0 ? <p className="nd-note">{t("screens.secrets.noCandidates")}</p> : null}
      <ProjectChoices frame={frame} projects={projects} chosen={chosen} onToggle={toggle} />
      <FieldError id={errorId} errorKey={errorKey} />
    </fieldset>
  );
}

// 下に畳んだ欄。中に理由が出るか、名前を変える必要があれば、開いて見せる
function MoreFields({ tool, draft, errors, anyTaken }: { tool: RegisteredTool | null; draft: RegisterDraft; errors: ReadonlyMap<number, FieldErrors>; anyTaken: boolean }) {
  const { t } = useI18n();
  const [more, setMore] = useState(false);
  const { rows, kind, delivery, setKind, setDelivery } = draft;
  const wrong = (key: string) => [...errors.values()].some((found) => found[key] !== undefined);
  const opened = more || wrong("kind") || wrong("delivery") || (tool !== null && (anyTaken || wrong("name")));
  return (
    <details open={opened} onToggle={(event) => setMore(event.currentTarget.open)} data-part="secret-more">
      <summary>{t(tool === null ? "screens.secrets.tools.settings" : "screens.secrets.tools.settingsNamed", { now: `${t(KIND_KEYS[kind])}・${t(DELIVERY_KEYS[delivery])}` })}</summary>
      {tool === null ? null : rows.map((row) => (row.entry.done || !row.entry.include ? null : <NameField key={row.index} row={row} tool={tool} draft={draft} errors={errors.get(row.index)} />))}
      <PassingFields kind={kind} delivery={delivery} onKind={setKind} onDelivery={setDelivery} />
    </details>
  );
}

// 値を空にしたときの扱いの注意。空にできるのは、プロジェクトの置き場か、値が 2 つ以上あるとき
function EmptyNote({ inProject, several }: { inProject: boolean; several: boolean }) {
  const { t } = useI18n();
  if (!inProject && !several) return null;
  return <p className="nd-note">{t(inProject ? "screens.secrets.emptyNote" : "screens.secrets.tools.blankNote")}</p>;
}

// 同じツールのシークレットがもうあるときの、違いを書き足す案内
function SameToolNote({ tool, registered }: { tool: RegisteredTool | null; registered: readonly Secret[] }) {
  const { t } = useI18n();
  if (tool === null || !registered.some((row) => row.tool === tool.id)) return null;
  return (
    <p className="nd-note" data-part="same-tool">
      {t("screens.secrets.tools.sameTool")}
    </p>
  );
}

// 値を入れる欄。送る欄のすべての後に、「登録」と「キャンセル」を 1 組だけ置く
function RegisterForm({ online, groupName, busy, notes, lead, onCreate, onCancel, onReplace, ...source }: FormProps) {
  const { t } = useI18n();
  const { tool, holder, frame, registered } = source;
  const draft = useRegisterDraft(source);
  const { rows, kind, change } = draft;
  const free = tool === null;
  const inProject = holder.holder === "project";
  // 外れた欄の理由。値の欄ごとに持つ
  const [errors, setErrors] = useState<ReadonlyMap<number, FieldErrors>>(new Map());
  const box = useRef<HTMLDivElement>(null);
  // 送れなかったら、外れた最初の欄へ移る。ボタンは欄の後にあり、理由がスクロールの外に出ることがある
  useEffect(() => {
    if (errors.size > 0) box.current?.querySelector<HTMLElement>('[aria-invalid="true"], fieldset[aria-describedby] input')?.focus();
  }, [errors]);

  // まだ登録していない値。済んだものと登録済みの名前は送らない
  const left = rows.filter(({ entry, taken }) => !entry.done && entry.include && taken === undefined);
  const anyDone = rows.some(({ entry }) => entry.done);
  const anyTaken = rows.some(({ entry, taken }) => !entry.done && taken !== undefined);
  // 自由入力でも、決まったツールの名前なら、そのツールとして登録し、案内を名前の下に出す
  const named = free ? toolNamed(rows[0]!.name) : null;
  const save = () => {
    const { items, invalid } = checkRows(left, draft, { holder, free, toolId: (tool ?? named)?.id });
    setErrors(invalid);
    // 確定した値は、ほかが残っていてもすぐに捨てる
    if (invalid.size === 0) onCreate(items, (index) => change(index, { value: "", sso: NO_SSO, done: true }));
  };
  // 値ごとでない欄の理由は、どの値でも同じ
  const shared = [...errors.values()][0] ?? {};

  const purpose = <PurposeField free={free} draft={draft} errorKey={shared["description"]} />;
  return (
    <div ref={box} data-part="secret-form">
      {free ? (
        <>
          <NameField row={rows[0]!} tool={tool} draft={draft} errors={errors.get(0)} />
          <p className="nd-note">{t("screens.secrets.nameNote")}</p>
          {named === null ? null : <ToolGuide tool={named} />}
          {purpose}
        </>
      ) : null}
      {rows.map((row) => (
        <div key={row.index} className={free ? undefined : "nd-secret-entry"} data-entry={free ? undefined : draft.first.names[row.index]}>
          {free ? null : <code>{row.name}</code>}
          {/* 空の値が必要な名前か要らない値かは、値が 2 つ以上あるプロジェクトの置き場でだけ選ばせる */}
          <EntryField row={row} tool={tool} draft={draft} errors={errors.get(row.index)} busy={busy} choosable={inProject && rows.length > 1} onReplace={onReplace} />
        </div>
      ))}
      <p className="nd-note">{t(kind === "env" ? "screens.secrets.envNote" : "screens.secrets.fileNote")}</p>
      <EmptyNote inProject={inProject} several={rows.length > 1} />
      {free ? null : purpose}
      {!anyTaken && !anyDone ? <SameToolNote tool={tool} registered={registered} /> : null}
      {inProject ? null : <ProjectsField frame={frame} draft={draft} errorKey={shared["project_ids"]} />}
      <MoreFields tool={tool} draft={draft} errors={errors} anyTaken={anyTaken} />
      {lead}
      {notes}
      {!busy && left.length > 0 && anyDone ? <p className="nd-note">{t("screens.secrets.tools.partial")}</p> : null}
      <div className="nd-pane-actions">
        <Button variant="primary" needsConnection={!online} disabled={busy || left.length === 0} onClick={save}>
          {groupName === undefined ? t("screens.secrets.create") : t("screens.accountGroups.registerIn", { group: groupName })}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
}
