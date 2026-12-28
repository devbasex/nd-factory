import { type ReactNode, useState } from "react";
import type { FrameState } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { candidatesOf, DELIVERY_KEYS, headingOf, KIND_KEYS, registeredTool, type Secret, type SecretHolder, SsoField, ssoErrors, tooLongValue, ValueField } from "./secret-parts.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type Change, type InstantSave, SaveField, SaveResult } from "./shared/instant-save.tsx";
import { errorsOf } from "./shared/settings-parts.tsx";

// シークレットの一覧の 1 行と、行を押すと開く詳細（docs/nd-factory/secrets-page.md の「ページの形」）。詳細は 1 つずつ変え、全体の「保存」を持たない。
// 値は書くだけで、書いた値は呼び手（secrets.tsx）のページの状態にだけ持つ

/** 開いている文字の欄。値を含むので、ページの状態にだけ持つ。kind は、値と一緒に変える渡し方。start_url と region は、AWS を 2 つの値で登録したものの欄 */
export type OpenField = { part: "value" | "start_url" | "region" | "use"; text: string; kind: Secret["kind"] };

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
  const where =
    holder.holder === "project" ? t("screens.secrets.detail.thisProject") : projects.length === 0 ? t("screens.secrets.noProjects") : t("screens.secrets.projects", { names: projects.map((id) => projectNameOf(frame, id)).join("・") });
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
        {editable && !open ? (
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
  field: OpenField | null;
  /** 欄を開く */
  onOpen: (field: OpenField) => void;
  /** 開いている欄の入力を変える */
  onField: (field: OpenField) => void;
  /** 書きかけの欄をやめる */
  onCancel: () => void;
  /** やめた入力に戻る案内 */
  kept: { part: OpenField["part"]; note: ReactNode } | null;
  /** 欄の保存が済んだ */
  onSaved: (part: OpenField["part"]) => void;
  onDelete: () => void;
  deleting: boolean;
};

/** 詳細。よく使う順に、値・渡すプロジェクト・何に使うか・渡すとき・渡し方・最後の変更と削除 */
export function SecretDetail({ secret, holder, frame, editable, online, save, field, onOpen, onField, onCancel, kept, onSaved, onDelete, deleting }: DetailProps) {
  const { t, locale } = useI18n();
  const [errors, setErrors] = useState<FieldErrors>({});
  const target = secret.secret_id;
  const Heading = headingOf(holder);
  const press = (change: Omit<Change<Secret>, "target" | "call"> & { fields: (after: Secret) => Record<string, unknown> }) => {
    const { fields, ...rest } = change;
    save.press({ ...rest, target, call: (after, base) => ({ op: "secrets.update", values: fields(after), ids: { ...holder, secret_id: target }, check: { version: base.version } }) });
  };
  const open = (next: OpenField) => {
    setErrors({});
    save.clear();
    onOpen(next);
  };
  // 欄の値を送る形で検査する。外れていれば、欄に理由を出して送らない
  const valid = (values: Record<string, unknown>, more: FieldErrors = {}) => {
    const found = { ...errorsOf("secrets.update", { ...holder, ...values }).errors, ...more };
    setErrors(found);
    return Object.keys(found).length === 0;
  };
  const part = (name: string, title: MessageKey, body: ReactNode) => (
    <section className="nd-secret-part" data-save-part={name} aria-label={t(title)}>
      <Heading>{t(title)}</Heading>
      {body}
      <SaveResult save={save} target={target} part={name} online={online} />
      {kept !== null && kept.part === name && field === null ? kept.note : null}
    </section>
  );
  const editButton = (name: OpenField["part"], label: MessageKey, text = "") => (
    <Button needsConnection={!online} disabled={save.saving(target, name)} data-edit={name} onClick={() => open({ part: name, text, kind: secret.kind })}>
      {t(label)}
    </Button>
  );

  const replaceValue = ({ text, kind }: OpenField) => {
    const values = { value: text, ...(kind === secret.kind ? {} : { kind }) };
    if (!valid(values, tooLongValue(text))) return;
    press({
      part: "value",
      next: (now) => ({ ...now, kind }),
      fields: () => values,
      // 値は読めないので、最後の変更が値の入れ替えで、1 つだけ版が進んでいれば、届いたとする
      landed: (read, _after, base) => read.version === base.version + 1 && read.value_updated_at === read.updated_at && read.kind === kind,
      done: secret.has_value ? "screens.secrets.detail.swapped" : "screens.secrets.detail.putDone",
      field: true,
      conflict: "screens.secrets.detail.conflictValue",
      onSaved: () => onSaved("value"),
    });
  };
  const valueField = (value: OpenField) => {
    const busy = save.saving(target, "value");
    return (
      <SaveField label={secret.has_value ? "screens.secrets.detail.swap" : "screens.secrets.create"} ready={value.text !== ""} busy={busy} online={online} onSave={() => replaceValue(value)} onCancel={onCancel}>
        <ValueField label={t("fields.secrets_update.value.label")} kind={value.kind} value={value.text} onChange={(text) => onField({ ...value, text })} errorKey={errors["value"]} busy={busy} />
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
  };
  const valueShown = secret.has_value ? (
    <>
      <p>{t("screens.secrets.detail.registered")}</p>
      <p className="nd-note">
        {t(secret.value_updated_at === null ? "screens.secrets.detail.valueAtUnknown" : "screens.secrets.detail.valueAt")} <TimeText iso={secret.value_updated_at ?? secret.updated_at} mode="absolute" />
      </p>
      {editable ? editButton("value", "screens.secrets.detail.replace") : null}
    </>
  ) : (
    <>
      <p>{t("screens.secrets.detail.noValueNote")}</p>
      {editable ? editButton("value", "screens.secrets.detail.put") : null}
    </>
  );

  // AWS を 2 つの値で登録したものは、開始 URL とリージョンを 1 つずつ直す。送らない方は変わらない
  const saveSso = (of: "start_url" | "region", typed: string) => {
    const text = typed.trim();
    const found = ssoErrors({ [of]: text });
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    if (of === "start_url") {
      press({
        part: of,
        next: (now) => now,
        fields: () => ({ value: { start_url: text } }),
        landed: (read, _after, base) => read.version === base.version + 1 && read.value_updated_at === read.updated_at && read.sso_region === base.sso_region,
        done: "screens.secrets.sso.startUrlSaved",
        field: true,
        conflict: "screens.secrets.detail.conflictValue",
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
  const ssoPart = (of: "start_url" | "region", title: MessageKey, shown: string, saved: string) => {
    const busy = save.saving(target, of);
    const effect = <p className="nd-note">{`${t("screens.secrets.detail.valueEffect")}${of === "start_url" ? ` ${t("screens.secrets.detail.noBack")}` : ""}`}</p>;
    return part(
      of,
      title,
      field?.part === of ? (
        <SaveField label="screens.secrets.save" ready={field.text.trim() !== ""} busy={busy} online={online} onSave={() => saveSso(of, field.text)} onCancel={onCancel}>
          <SsoField of={of} value={field.text} saved={saved} onChange={(text) => onField({ ...field, text })} errors={errors} busy={busy} />
          {effect}
        </SaveField>
      ) : (
        <>
          <p>{shown}</p>
          {editable ? editButton(of, of === "start_url" ? "screens.secrets.sso.editStartUrl" : "screens.secrets.sso.editRegion", saved) : null}
        </>
      ),
    );
  };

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
  const projects =
    holder.holder === "project" ? (
      <p>{t("screens.secrets.detail.thisProject")}</p>
    ) : (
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
  // 名前からツールが分かるものは、用途の文を案として出す
  const draft = secret.description === null ? (registeredTool(secret.tool)?.description[locale] ?? null) : null;
  const useShown = (
    <>
      {secret.description === null ? <StatusBadge tone="waiting" labelKey="screens.secrets.detail.noUse" /> : <p>{secret.description}</p>}
      {draft === null ? null : <p>{t("screens.secrets.detail.draft", { text: draft })}</p>}
      <p className="nd-note">{t("screens.secrets.detail.useEffect")}</p>
      {editable ? (
        <div className="nd-pane-actions">
          {draft === null ? null : (
            <Button needsConnection={!online} onClick={() => saveUse(draft, false)}>
              {t("screens.secrets.detail.saveDraft")}
            </Button>
          )}
          {editButton("use", secret.description === null && draft === null ? "screens.secrets.detail.writeUse" : "screens.secrets.detail.editUse", secret.description ?? draft ?? "")}
        </div>
      ) : null}
    </>
  );
  const useField = (use: OpenField) => (
    <SaveField label="screens.secrets.save" ready={use.text.trim() !== ""} busy={save.saving(target, "use")} online={online} onSave={() => saveUse(use.text, true)} onCancel={onCancel}>
      <TextField label={t("screens.secrets.detail.use")} value={use.text} onChange={(text) => onField({ ...use, text })} errorKey={errors["description"]} saved={secret.description ?? ""} multiline />
      <p className="nd-note">{t("screens.secrets.detail.useEffect")}</p>
    </SaveField>
  );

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
    <div className="nd-secret-detail" data-part="secret-detail">
      {secret.sso_region === null ? (
        part("value", "fields.secrets_create.value.label", field?.part === "value" ? valueField(field) : valueShown)
      ) : (
        <>
          {ssoPart("start_url", "screens.secrets.sso.startUrl", t("screens.secrets.detail.registered"), "")}
          {ssoPart("region", "screens.secrets.sso.region", secret.sso_region, secret.sso_region)}
        </>
      )}
      {part("projects", "screens.secrets.detail.passedTo", projects)}
      {part("use", "screens.secrets.detail.use", field?.part === "use" ? useField(field) : useShown)}
      {part(
        "when",
        "screens.secrets.detail.when",
        <>
          <label>
            <input type="checkbox" checked={secret.delivery === "always"} disabled={!editable || !online} onChange={(event) => toggleAlways(event.target.checked, event.target)} />
            <span>{t(DELIVERY_KEYS.always)}</span>
          </label>
          {editable ? <p className="nd-note">{t("screens.secrets.detail.whenEffect")}</p> : null}
        </>,
      )}
      {part(
        "how",
        "screens.secrets.detail.how",
        <>
          <p>{t(KIND_KEYS[secret.kind])}</p>
          {/* 2 つの値で登録したものは、ファイルでだけ渡せる */}
          {editable && secret.sso_region === null ? <p className="nd-note">{t("screens.secrets.detail.kindNote")}</p> : null}
        </>,
      )}
      <div className="nd-secret-part">
        <p className="nd-note">
          {t("screens.secrets.detail.lastChange")} <TimeText iso={secret.updated_at} mode="absolute" />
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
