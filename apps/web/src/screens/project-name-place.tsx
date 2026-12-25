import { type ReactNode, useRef, useState } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { Button } from "../ui/button.tsx";
import { TextField } from "../ui/text-field.tsx";
import type { Project, ProjectDetail, ProjectItemProps, Repository } from "./project-item.ts";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type InstantSave, SaveField, SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { PrivateRepositoryChoice } from "./shared/private-repository.tsx";
import type { ScreenReadView } from "./shared/read.ts";
import { KeptNote } from "./shared/settings-parts.tsx";

// プロジェクトの設定の項目「名前」と「共有文書の置き場」の中身と、その保存・「元に戻す」（docs/nd-factory/project-settings.md の「保存と元に戻す」）

type NamePlaceItem = "name" | "shared-documents";

export type NamePlace = {
  save: InstantSave<Project>;
  /** 送っている変更を重ねたプロジェクト。読めていなければ null */
  project: Project | null;
  /** 名前の欄の入力。欄を開いていなければ null */
  draft: string | null;
  setDraft(text: string | null): void;
  /** やめた名前の入力。無ければ null */
  kept: string | null;
  /** 名前の欄を開く。開いていれば、入力をそのままにする */
  editName(text: string): void;
  cancelName(): void;
  /** 名前を保存した。保存の間に別の入力になっていれば、欄を閉じない */
  nameSaved(name: string): void;
  /** 項目の行のすぐ下に出す、保存しているところか結果。無ければ null */
  resultAt(item: string): ReactNode;
};

/** 名前と共有文書の置き場の保存。どちらも同じプロジェクトの版を条件に送るので、1 つの列で順に送る */
export function useNamePlace(client: RouteClient<"R28">, io: ScreenIo, { projectId, returnTo, read }: { projectId: string; returnTo: string; read: ScreenReadView<ProjectDetail> }): NamePlace {
  const save = useInstantSave<Project, "R28">(client, io, {
    returnTo,
    routeProjectId: projectId,
    read,
    stateOf: () => (read.kind === "rows" ? (read.value.project ?? undefined) : undefined),
    versionOf: (project) => project.version,
    // 応答は版だけを返す
    confirmed: (item, after) => ({ ...after, version: item["version"] as number }),
  });
  const [draft, setDraft] = useState<string | null>(null);
  const [kept, setKept] = useState<string | null>(null);
  const project = save.shown(projectId) ?? null;
  return {
    save,
    project,
    draft,
    setDraft,
    kept,
    editName: (text) => {
      save.clear();
      setKept(null);
      setDraft((now) => now ?? text);
    },
    cancelName: () => {
      save.clear();
      setKept(draft === project?.name || draft === "" ? null : draft);
      setDraft(null);
    },
    nameSaved: (name) => setDraft((now) => (now === name ? null : now)),
    resultAt: (item) =>
      save.saving(projectId, item) || (save.note?.target === projectId && save.note.part === item) ? (
        <div data-save-part={item}>
          <SaveResult save={save} target={projectId} part={item} online={io.online()} />
        </div>
      ) : null,
  };
}

// 結果の「元に戻す」の後にフォーカスを返す所。押したボタンは保存すると消えるので、消えない行のボタンにする
const quickOf = (at: Element | null): { origin?: HTMLElement } => {
  const origin = at?.closest("[data-item]")?.querySelector<HTMLElement>('[data-part="quick"] button');
  return origin == null ? {} : { origin };
};

type NamePlaceProps = ProjectItemProps & { edits: NamePlace };

/** 名前。読む形で出し、行の「編集」で欄を開く。onOpen は、入力を入れて欄を開きフォーカスを移す、onClosed は、欄を閉じた後 */
export function NameSection({ project, owner, action, io, edits, onOpen, onClosed }: NamePlaceProps & { onOpen: (text: string) => void; onClosed: () => void }) {
  const { t } = useI18n();
  const box = useRef<HTMLElement>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const { save, draft, kept } = edits;
  const submit = (name: string) => {
    const invalid = fieldErrorsOf(checkFields("projects.update", { name }));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    action.setNote(null);
    save.press({
      target: project.project_id,
      part: "name" satisfies NamePlaceItem,
      next: (now) => ({ ...now, name }),
      call: (after, base) => ({ op: "projects.update", values: { name: after.name }, ids: { project_id: project.project_id }, check: { version: base.version } }),
      landed: (read, after) => read.name === after.name,
      done: "screens.projectSettings.states.renamed",
      undo: { done: "screens.projectSettings.states.renameUndone" },
      field: true,
      onSaved: () => {
        edits.nameSaved(name);
        onClosed();
      },
      ...quickOf(box.current),
    });
  };
  const cancel = () => {
    setErrors({});
    edits.cancelName();
    onClosed();
  };
  return (
    <section ref={box} aria-label={t("screens.projectSettings.sections.name")} data-section="name">
      {owner && draft !== null ? (
        <SaveField label="screens.projectSettings.actions.saveName" ready={draft !== project.name} busy={save.saving(project.project_id, "name")} online={io.online()} onSave={() => submit(draft)} onCancel={cancel}>
          <TextField label={t("fields.projects_update.name.label")} value={draft} onChange={edits.setDraft} errorKey={errors["name"]} saved={project.name} />
        </SaveField>
      ) : (
        <>
          <p data-part="name">{project.name}</p>
          {kept === null ? null : <KeptNote onRestore={() => onOpen(kept)} />}
        </>
      )}
    </section>
  );
}

/** 置き場を決めるか、外す（null）。onSaved は確定した後 */
function savePlace({ project, action, edits }: NamePlaceProps, github_repo: string | null, at: Element, onSaved?: () => void): void {
  const removing = github_repo === null;
  action.setNote(null);
  edits.save.press({
    target: project.project_id,
    part: "shared-documents" satisfies NamePlaceItem,
    next: (now) => ({ ...now, shared_document_repository: github_repo }),
    call: (after, base) => ({ op: "shared_document_places.update", values: { github_repo: after.shared_document_repository }, ids: { project_id: project.project_id }, check: { version: base.version } }),
    landed: (read, after) => read.shared_document_repository === after.shared_document_repository,
    done: removing ? "screens.sharedDocuments.removed" : "screens.sharedDocuments.saved",
    undo: { done: removing ? "screens.sharedDocuments.removeUndone" : "screens.sharedDocuments.undone" },
    // 選ぶ欄は失敗しても開いたままなので、そのボタンから送り直す
    field: !removing,
    ...(onSaved === undefined ? {} : { onSaved }),
    ...quickOf(at),
  });
}

/** 共有文書の置き場の今の値と、設定の削除。選ぶ・変えるは、行のボタンが PlaceChoice を開く */
export function SharedDocumentsSection(props: NamePlaceProps) {
  const { t } = useI18n();
  const { project, owner, io } = props;
  const place = project.shared_document_repository;
  return (
    <section aria-label={t("screens.sharedDocuments.title")} data-section="shared-documents">
      <p className="nd-note">{t("screens.sharedDocuments.lead")}</p>
      <p data-part="place">{place ?? t("screens.sharedDocuments.none")}</p>
      {owner && place !== null ? (
        <>
          <p>
            <Button needsConnection={!io.online()} onClick={(event) => savePlace(props, null, event.currentTarget)}>
              {t("screens.sharedDocuments.remove")}
            </Button>
          </p>
          <p className="nd-note">{t("screens.sharedDocuments.keepNote")}</p>
        </>
      ) : null}
    </section>
  );
}

/** 共有文書の置き場を選ぶ欄。候補は GitHub から読むので、行のボタンを押してから描く */
export function PlaceChoice({ repositories, onSaved, ...props }: NamePlaceProps & { repositories: readonly Repository[]; onSaved: () => void }) {
  const { t } = useI18n();
  const { project, client, io, returnTo, edits } = props;
  return (
    <PrivateRepositoryChoice {...{ client, io, returnTo }} teamId={project.team_id} words="screens.sharedDocuments" name="shared_document_repository" registered={repositories.map((r) => r.github_repo)}>
      {(picked) => (
        <p>
          <Button variant="primary" needsConnection={!io.online()} disabled={edits.save.saving(project.project_id, "shared-documents")} onClick={(event) => savePlace(props, picked, event.currentTarget, onSaved)}>
            {t("screens.sharedDocuments.save")}
          </Button>
        </p>
      )}
    </PrivateRepositoryChoice>
  );
}
