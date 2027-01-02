import { type ReactNode, useState } from "react";
import type { FrameState } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { type FilledValue, FillArea, SecretValue, useFill, versionToReplace } from "./secret-value.tsx";
import { candidatesOf, DELIVERY_KEYS, headingOf, KIND_KEYS, registeredTool, type Secret, type SecretHolder, SsoField, ssoErrors, tooLongValue, ValueField } from "./secret-parts.tsx";
import { SecretShares, type Unshare, useSharedText } from "./secret-shares.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { GroupScope } from "./shared/account-groups.ts";
import type { FieldErrors } from "./shared/form.ts";
import { type Change, type InstantSave, SaveField, SaveResult } from "./shared/instant-save.tsx";
import type { SecretReader } from "./shared/secret-reader.ts";
import { errorsOf } from "./shared/settings-parts.tsx";

// シークレットの一覧の 1 行と、行を押すと開く詳細（docs/nd-factory/secrets-page.md の「ページの形」）。詳細は 1 つずつ変え、全体の「保存」を持たない。
// 書いた値と、本人の確認の後に欄へ入れた今の値は、呼び手（secrets.tsx）のページの状態にだけ持つ

/** 開いている文字の欄。値を含むので、ページの状態にだけ持つ。kind は、値と一緒に変える渡し方。start_url と region は、AWS を 2 つの値で登録したものの欄。filled は、欄に入れた今の値 */
export type OpenField = { part: "value" | "start_url" | "region" | "use"; text: string; kind: Secret["kind"]; filled?: FilledValue };

const has = (secret: Secret, id: string) => secret.project_ids?.includes(id) === true;
const sameProjects = (a: Secret, b: Secret) => [...(a.project_ids ?? [])].sort().join() === [...(b.project_ids ?? [])].sort().join();

export type RowProps = {
  secret: Secret;
  holder: SecretHolder;
  frame: FrameState;
  editable: boolean;
  online: boolean;
  open: boolean;
  onToggle: () => void;
  onReplace: () => void;
  children: ReactNode;
};

/** 一覧の 1 行。押すと、すぐ下に詳細（children）が開く */
export function SecretRow({ secret, holder, frame, editable, online, open, onToggle, onReplace, children }: RowProps) {
  const { t, locale } = useI18n();
  const tool = registeredTool(secret.tool);
  const label = tool === null ? undefined : tool.names.length === 1 ? tool.labels[0] : tool.labels[tool.names.indexOf(secret.name)];
  const projects = secret.project_ids ?? [];
  const sharedText = useSharedText(secret, frame, editable);
  const where =
    holder.holder === "project" ? sharedText : projects.length === 0 ? t("screens.secrets.noProjects") : t("screens.secrets.projects", { names: projects.map((id) => projectNameOf(frame, id)).join("・") });
  return (
    <li className="nd-secret" data-secret={secret.name}>
      <div className="nd-secret-row">
        <button type="button" className="nd-secret-open" aria-expanded={open} data-open={secret.secret_id} onClick={onToggle}>
          <code>{secret.name}</code>
          <span className="nd-note">{tool === null ? t("screens.secrets.detail.noTool") : [tool.name[locale], ...(label === undefined ? [] : [label[locale]])].join("・")}</span>
          {secret.has_value ? null : <StatusBadge tone="waiting" labelKey="screens.secrets.noValue" />}
          {secret.description === null ? <StatusBadge tone="waiting" labelKey="screens.secrets.detail.noUse" /> : <span>{secret.description}</span>}
          <span className="nd-note" data-part="where">
            {where}・{t(DELIVERY_KEYS[secret.delivery])}
          </span>
        </button>
        {editable && !open && secret.received !== true ? (
          <Button disabled={!online} aria-label={t(secret.has_value ? "screens.secrets.detail.replaceOf" : "screens.secrets.detail.putOf", { name: secret.name })} onClick={onReplace}>
            {t(secret.has_value ? "screens.secrets.detail.replace" : "screens.secrets.detail.put")}
          </Button>
        ) : null}
      </div>
      {open ? children : null}
    </li>
  );
}

export type DetailProps = {
  secret: Secret;
  holder: SecretHolder;
  frame: FrameState;
  editable: boolean;
  online: boolean;
  save: InstantSave<Secret>;
  /** 登録済みの値を読む口。null なら、値を見る操作を出さない */
  reader: SecretReader | null;
  field: OpenField | null;
  /** 欄を開く */
  onOpen: (field: OpenField) => void;
  /** 開いている欄の入力を変える */
  onField: (field: OpenField) => void;
  /** 今の値を入れた欄が、閉じずにページから消えた */
  onDropFilled: (filled: FilledValue) => void;
  /** 書きかけの欄をやめる */
  onCancel: () => void;
  /** やめた入力に戻る案内 */
  kept: { part: OpenField["part"]; note: ReactNode } | null;
  /** 欄の保存が済んだ */
  onSaved: (part: OpenField["part"]) => void;
  /** アカウントグループを 2 つ以上持つ人が選んでいるもの。無ければ、移す欄を出さない */
  group: GroupScope | undefined;
  /** 別のアカウントグループへ移した */
  onMoved: () => void;
  onDelete: () => void;
  /** 別のプロジェクトへ渡したことを取りやめる */
  onUnshare: (unshare: Unshare) => void;
  deleting: boolean;
};

/** 詳細のまとまりが共に使うもの。欄の理由は、欄を閉じて「入力に戻る」で戻しても残るよう、まとまりでなく詳細が持つ */
type Detail = DetailProps & {
  errors: FieldErrors;
  setErrors: (errors: FieldErrors) => void;
  /** 変えた項目だけを、版を添えて送る。version は、今の状態の版でないものを照らすとき */
  press: (change: Omit<Change<Secret>, "target" | "call"> & { fields: (after: Secret) => Record<string, unknown>; version?: (base: Secret) => number }) => void;
  /** 欄の値を送る形で検査する。外れていれば、欄に理由を出して送らない */
  valid: (values: Record<string, unknown>, more?: FieldErrors) => boolean;
  /** 前の理由と結果を消して、欄を開く */
  open: (field: OpenField) => void;
};

function useDetail(props: DetailProps): Detail {
  const { secret, holder, save, onOpen } = props;
  const [errors, setErrors] = useState<FieldErrors>({});
  const target = secret.secret_id;
  return {
    ...props,
    errors,
    setErrors,
    press: ({ fields, version = (base) => base.version, ...rest }) =>
      save.press({ ...rest, target, call: (after, base) => ({ op: "secrets.update", values: fields(after), ids: { ...holder, secret_id: target }, check: { version: version(base) } }) }),
    valid: (values, more = {}) => {
      const found = { ...errorsOf("secrets.update", { ...holder, ...values }).errors, ...more };
      setErrors(found);
      return Object.keys(found).length === 0;
    },
    open: (next) => {
      setErrors({});
      save.clear();
      onOpen(next);
    },
  };
}

type PartProps = { detail: Detail };

/** 詳細のまとまり 1 つ。見出しと中身の下に、保存の結果と、やめた入力に戻る案内を出す */
function Part({ detail, name, title, children }: PartProps & { name: string; title: MessageKey; children: ReactNode }) {
  const { t } = useI18n();
  const { secret, holder, save, online, kept, field } = detail;
  const Heading = headingOf(holder);
  return (
    <section className="nd-secret-part" data-save-part={name} aria-label={t(title)}>
      <Heading>{t(title)}</Heading>
      {children}
      <SaveResult save={save} target={secret.secret_id} part={name} online={online} />
      {kept !== null && kept.part === name && field === null ? kept.note : null}
    </section>
  );
}

/** 欄を開くボタン。text は、欄に初めから入れておく文 */
function EditButton({ detail, part, label, text = "" }: PartProps & { part: OpenField["part"]; label: MessageKey; text?: string }) {
  const { t } = useI18n();
  const { secret, save, online, open } = detail;
  return (
    <Button needsConnection={!online} disabled={save.saving(secret.secret_id, part)} data-edit={part} onClick={() => open({ part, text, kind: secret.kind })}>
      {t(label)}
    </Button>
  );
}

/** 値か開始 URL の欄に、今の値を入れて直すこと */
function useFilling({ secret, reader, online, open, onDropFilled, onCancel }: Detail, field: OpenField) {
  return useFill({ secret, reader, online, text: field.text, filled: field.filled, onFill: (text, filled) => open({ ...field, text, filled }), onDrop: onDropFilled, onCancel });
}

function ValueEdit({ detail, value }: PartProps & { value: OpenField }) {
  const { t } = useI18n();
  const { secret, save, online, errors, press, valid, onField, onCancel, onSaved } = detail;
  const busy = save.saving(secret.secret_id, "value");
  const area = useFilling(detail, value);
  const replaceValue = () => {
    const { kind } = value;
    const text = area.toSend;
    const values = { value: text, ...(kind === secret.kind ? {} : { kind }) };
    if (!valid(values, tooLongValue(text))) return;
    press({
      part: "value",
      next: (now) => ({ ...now, kind }),
      fields: () => values,
      version: (base) => versionToReplace(base, value.filled),
      // 値は読み直さないので、最後の変更が値の入れ替えで、1 つだけ版が進んでいれば、届いたとする
      landed: (read, _after, base) => read.version === versionToReplace(base, value.filled) + 1 && read.value_updated_at === read.updated_at && read.kind === kind,
      done: secret.has_value ? "screens.secrets.detail.swapped" : "screens.secrets.detail.putDone",
      field: true,
      conflict: value.filled === undefined ? "screens.secrets.detail.conflictValue" : "screens.secretValue.conflict",
      onSaved: () => onSaved("value"),
    });
  };
  return (
    <SaveField label={secret.has_value ? "screens.secrets.detail.swap" : "screens.secrets.create"} ready={area.isReady} busy={busy} online={online} onSave={replaceValue} onCancel={onCancel}>
      <FillArea area={area}>
        <ValueField label={t("fields.secrets_update.value.label")} kind={value.kind} value={value.text} onChange={(text) => onField({ ...value, text })} errorKey={errors["value"]} busy={busy} shown={area.isFilled} />
      </FillArea>
      <details>
        <summary>{t("screens.secrets.detail.changeKind")}</summary>
        <SelectField
          label={t("fields.secrets_update.kind.label")}
          value={value.kind}
          options={(["env", "file"] as const).map((kind) => ({ value: kind, label: t(KIND_KEYS[kind]) }))}
          onChange={(kind) => onField({ ...value, kind: kind as Secret["kind"] })}
        />
        <p className="nd-note">{t(value.kind === "env" ? "screens.secrets.envNote" : "screens.secrets.fileNote")}</p>
      </details>
      <p className="nd-note">{secret.has_value ? `${t("screens.secrets.detail.valueEffect")} ${t("screens.secrets.detail.noBack")}` : t("screens.secrets.detail.putEffect")}</p>
    </SaveField>
  );
}

/** 登録済みの値。書き換えられる人には伏せた値を、ほかの人には登録済みであることだけを出す */
function RegisteredValue({ detail: { secret, editable, online, reader } }: PartProps) {
  const { t } = useI18n();
  if (reader === null) return <p>{t("screens.secrets.detail.registered")}</p>;
  return editable ? <SecretValue key={secret.value_updated_at} {...{ secret, reader, online }} /> : <p>{t("screens.secretValue.registered")}</p>;
}

function ValueShown({ detail }: PartProps) {
  const { t } = useI18n();
  const { secret, editable } = detail;
  return secret.has_value ? (
    <>
      <RegisteredValue detail={detail} />
      {/* 渡されたものの updated_at は渡された日時なので、値の日時の代わりにしない */}
      {secret.received === true && secret.value_updated_at === null ? null : (
        <p className="nd-note">
          {t(secret.value_updated_at === null ? "screens.secrets.detail.valueAtUnknown" : "screens.secrets.detail.valueAt")} <TimeText iso={secret.value_updated_at ?? secret.updated_at} mode="absolute" />
        </p>
      )}
      {editable ? <EditButton detail={detail} part="value" label="screens.secrets.detail.replace" /> : null}
    </>
  ) : (
    <>
      <p>{t("screens.secrets.detail.noValueNote")}</p>
      {editable ? <EditButton detail={detail} part="value" label="screens.secrets.detail.put" /> : null}
    </>
  );
}

type SsoPartProps = PartProps & { of: "start_url" | "region"; title: MessageKey; shown: ReactNode; saved: string };

/** 開始 URL かリージョンの欄 */
function SsoEdit({ detail, of, field, saved }: Omit<SsoPartProps, "title" | "shown"> & { field: OpenField }) {
  const { t } = useI18n();
  const { secret, save, online, errors, setErrors, press, onField, onCancel, onSaved } = detail;
  const busy = save.saving(secret.secret_id, of);
  // リージョンは伏せていないので、今の値を入れる操作を出さない
  const area = useFilling(of === "start_url" ? detail : { ...detail, reader: null }, field);
  const saveSso = () => {
    const text = area.toSend.trim();
    const found = ssoErrors({ [of]: text });
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    if (of === "start_url") {
      press({
        part: of,
        next: (now) => now,
        fields: () => ({ value: { start_url: text } }),
        version: (base) => versionToReplace(base, field.filled),
        landed: (read, _after, base) => read.version === versionToReplace(base, field.filled) + 1 && read.value_updated_at === read.updated_at && read.sso_region === base.sso_region,
        done: "screens.secrets.sso.startUrlSaved",
        field: true,
        conflict: field.filled === undefined ? "screens.secrets.detail.conflictValue" : "screens.secretValue.conflict",
        onSaved: () => onSaved(of),
      });
    } else {
      press({
        part: of,
        next: (now) => ({ ...now, sso_region: text }),
        fields: (after) => ({ value: { region: after.sso_region } }),
        landed: (read, after) => read.sso_region === after.sso_region,
        done: "screens.secrets.sso.regionSaved",
        undo: { done: "screens.secrets.detail.undone" },
        field: true,
        onSaved: () => onSaved(of),
      });
    }
  };
  return (
    <SaveField label="screens.secrets.save" ready={area.isReady && field.text.trim() !== ""} busy={busy} online={online} onSave={saveSso} onCancel={onCancel}>
      <FillArea area={area}>
        <SsoField of={of} value={field.text} saved={saved} onChange={(text) => onField({ ...field, text })} errors={errors} busy={busy} shown={area.isFilled} />
      </FillArea>
      <p className="nd-note">{`${t("screens.secrets.detail.valueEffect")}${of === "start_url" ? ` ${t("screens.secrets.detail.noBack")}` : ""}`}</p>
    </SaveField>
  );
}

/** AWS を 2 つの値で登録したものの、開始 URL かリージョン。1 つずつ直し、送らない方は変わらない */
function SsoPart({ detail, of, title, shown, saved }: SsoPartProps) {
  const { field, editable } = detail;
  return (
    <Part detail={detail} name={of} title={title}>
      {field?.part === of ? (
        <SsoEdit {...{ detail, of, field, saved }} />
      ) : (
        <>
          {shown}
          {editable ? <EditButton detail={detail} part={of} label={of === "start_url" ? "screens.secrets.sso.editStartUrl" : "screens.secrets.sso.editRegion"} text={saved} /> : null}
        </>
      )}
    </Part>
  );
}

/** 値のまとまり。AWS を 2 つの値で登録したものは、開始 URL とリージョンに分ける */
function ValueParts({ detail }: PartProps) {
  const { secret, field } = detail;
  if (secret.sso_region === null) {
    return (
      <Part detail={detail} name="value" title="fields.secrets_create.value.label">
        {field?.part === "value" ? <ValueEdit detail={detail} value={field} /> : <ValueShown detail={detail} />}
      </Part>
    );
  }
  return (
    <>
      <SsoPart detail={detail} of="start_url" title="screens.secrets.sso.startUrl" shown={<RegisteredValue detail={detail} />} saved="" />
      <SsoPart detail={detail} of="region" title="screens.secrets.sso.region" shown={<p>{secret.sso_region}</p>} saved={secret.sso_region} />
    </>
  );
}

function ProjectChoices({ detail }: PartProps) {
  const { t } = useI18n();
  const { secret, holder, frame, editable, online, press } = detail;
  const toggleProject = (id: string, on: boolean, origin: HTMLElement) =>
    press({
      part: "projects",
      next: (now) => ({ ...now, project_ids: [...(now.project_ids ?? []).filter((other) => other !== id), ...(on ? [id] : [])] }),
      fields: (after) => ({ project_ids: after.project_ids }),
      landed: sameProjects,
      done: { key: on ? "screens.secrets.detail.onTo" : "screens.secrets.detail.offTo", params: { name: projectNameOf(frame, id) } },
      undo: { done: on ? "screens.secrets.detail.undoneWide" : "screens.secrets.detail.undone" },
      origin,
    });
  const candidates = [...new Set([...candidatesOf(frame, holder), ...(secret.project_ids ?? [])])];
  return (
    <>
      {candidates.length === 0 ? <p className="nd-note">{t("screens.secrets.noCandidates")}</p> : null}
      {candidates.map((id) => (
        <label key={id}>
          <input type="checkbox" checked={has(secret, id)} disabled={!editable || !online} onChange={(event) => toggleProject(id, event.target.checked, event.target)} />
          <span>{projectNameOf(frame, id)}</span>
        </label>
      ))}
      {editable ? <p className="nd-note">{t("screens.secrets.detail.projectsEffect")}</p> : null}
    </>
  );
}

function UsePart({ detail }: PartProps) {
  const { t } = useI18n();
  const { secret, field, save, online, errors, press, valid, onField, onCancel, onSaved } = detail;
  const saveUse = (text: string, isField: boolean) => {
    const description = text.trim();
    if (!valid({ description })) return;
    press({
      part: "use",
      next: (now) => ({ ...now, description }),
      fields: (after) => ({ description: after.description }),
      landed: (read, after) => read.description === after.description,
      done: "screens.secrets.detail.useSaved",
      undo: { done: "screens.secrets.detail.undone" },
      field: isField,
      ...(isField ? { onSaved: () => onSaved("use") } : {}),
    });
  };
  return (
    <Part detail={detail} name="use" title="screens.secrets.detail.use">
      {field?.part === "use" ? (
        <SaveField label="screens.secrets.save" ready={field.text.trim() !== ""} busy={save.saving(secret.secret_id, "use")} online={online} onSave={() => saveUse(field.text, true)} onCancel={onCancel}>
          <TextField label={t("screens.secrets.detail.use")} value={field.text} onChange={(text) => onField({ ...field, text })} errorKey={errors["description"]} saved={secret.description ?? ""} multiline />
          <p className="nd-note">{t("screens.secrets.detail.useEffect")}</p>
        </SaveField>
      ) : (
        <UseShown detail={detail} onDraft={(draft) => saveUse(draft, false)} />
      )}
    </Part>
  );
}

function UseShown({ detail, onDraft }: PartProps & { onDraft: (draft: string) => void }) {
  const { t, locale } = useI18n();
  const { secret, editable, online } = detail;
  // 名前からツールが分かるものは、用途の文を案として出す
  const draft = secret.description === null ? (registeredTool(secret.tool)?.description[locale] ?? null) : null;
  const text = secret.description ?? draft;
  return (
    <>
      {secret.description === null ? <StatusBadge tone="waiting" labelKey="screens.secrets.detail.noUse" /> : <p>{secret.description}</p>}
      {draft === null ? null : <p>{t("screens.secrets.detail.draft", { text: draft })}</p>}
      <p className="nd-note">{t("screens.secrets.detail.useEffect")}</p>
      {editable ? (
        <div className="nd-pane-actions">
          {draft === null ? null : (
            <Button needsConnection={!online} onClick={() => onDraft(draft)}>
              {t("screens.secrets.detail.saveDraft")}
            </Button>
          )}
          <EditButton detail={detail} part="use" label={text === null ? "screens.secrets.detail.writeUse" : "screens.secrets.detail.editUse"} text={text ?? ""} />
        </div>
      ) : null}
    </>
  );
}

function WhenPart({ detail }: PartProps) {
  const { t } = useI18n();
  const { secret, editable, online, press } = detail;
  const toggleAlways = (on: boolean, origin: HTMLElement) =>
    press({
      part: "when",
      next: (now) => ({ ...now, delivery: on ? "always" : "ask" }),
      fields: (after) => ({ delivery: after.delivery }),
      landed: (read, after) => read.delivery === after.delivery,
      done: on ? "screens.secrets.detail.onAlways" : "screens.secrets.detail.offAlways",
      undo: { done: on ? "screens.secrets.detail.undoneWide" : "screens.secrets.detail.undone" },
      origin,
    });
  return (
    <Part detail={detail} name="when" title="screens.secrets.detail.when">
      <label>
        <input type="checkbox" checked={secret.delivery === "always"} disabled={!editable || !online} onChange={(event) => toggleAlways(event.target.checked, event.target)} />
        <span>{t(DELIVERY_KEYS.always)}</span>
      </label>
      {editable ? <p className="nd-note">{t("screens.secrets.detail.whenEffect")}</p> : null}
    </Part>
  );
}

/** アカウントグループを移す欄。選ぶとすぐ移る */
function GroupPart({ detail, group: { places } }: PartProps & { group: GroupScope }) {
  const { t } = useI18n();
  const { secret, online, press, onMoved } = detail;
  const labelOf = (value: Secret["account_group"]) => places.find((place) => place.value === value)?.label ?? "";
  const move = (to: Secret["account_group"]) =>
    press({
      part: "group",
      next: (now) => ({ ...now, account_group: to }),
      fields: (after) => ({ account_group: after.account_group }),
      landed: (read, after) => read.account_group === after.account_group,
      done: { key: "screens.accountGroups.moved", params: { group: labelOf(to) } },
      undo: { done: "screens.secrets.detail.undoneWide" },
      onSaved: onMoved,
    });
  return (
    <Part detail={detail} name="group" title="screens.accountGroups.select">
      <SelectField label={t("screens.accountGroups.moveTo")} value={secret.account_group ?? ""} disabled={!online} options={places} onChange={(value) => move(value as Secret["account_group"])} />
      <p className="nd-note">{t("screens.accountGroups.moveEffect")}</p>
    </Part>
  );
}

/** 詳細。よく使う順に、値・渡すプロジェクト・何に使うか・渡すとき・渡し方・最後の変更と削除 */
export function SecretDetail(props: DetailProps) {
  const { t } = useI18n();
  const { secret, holder, frame, online, group, onDelete, onUnshare, deleting } = props;
  // 渡されたものは、登録した元のプロジェクトでだけ変えられる。持ち主がここでできるのは、取りやめだけ
  const editable = props.editable && secret.received !== true;
  const detail = useDetail({ ...props, editable });
  return (
    <div className="nd-secret-detail" data-part="secret-detail">
      <ValueParts detail={detail} />
      <Part detail={detail} name="projects" title="screens.secrets.detail.passedTo">
        {holder.holder === "project" ? <SecretShares {...{ secret, frame, online, onUnshare }} owner={props.editable} disabled={deleting} /> : <ProjectChoices detail={detail} />}
      </Part>
      <UsePart detail={detail} />
      <WhenPart detail={detail} />
      {group === undefined ? null : <GroupPart detail={detail} group={group} />}
      <Part detail={detail} name="how" title="screens.secrets.detail.how">
        <p>{t(KIND_KEYS[secret.kind])}</p>
        {/* 2 つの値で登録したものは、ファイルでだけ渡せる */}
        {editable && secret.sso_region === null ? <p className="nd-note">{t("screens.secrets.detail.kindNote")}</p> : null}
      </Part>
      <div className="nd-secret-part">
        <p className="nd-note">
          {t(secret.received === true ? "screens.secrets.shares.receivedAt" : "screens.secrets.detail.lastChange")} <TimeText iso={secret.updated_at} mode="absolute" />
        </p>
        {editable ? (
          <Button variant="danger" needsConnection={!online} disabled={deleting} onClick={onDelete}>
            {t("screens.secrets.delete")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
