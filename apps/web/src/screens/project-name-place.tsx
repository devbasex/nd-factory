import { useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { Button } from "../ui/button.tsx";
import { TextField } from "../ui/text-field.tsx";
import type { ProjectItemProps, Repository } from "./project-item.ts";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { PrivateRepositoryChoice } from "./shared/private-repository.tsx";

// プロジェクトの設定の項目「名前」と「共有文書の置き場」の中身（docs/nd-factory/project-settings.md の「項目の行」）

export function NameSection({ project, owner, action, io }: ProjectItemProps) {
  const { t } = useI18n();
  const [name, setName] = useState(project.name);
  const [errors, setErrors] = useState<FieldErrors>({});
  const submit = () => {
    const invalid = fieldErrorsOf(checkFields("projects.update", { name }));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    action.run("projects.update", { name }, { ids: { project_id: project.project_id }, check: { version: project.version } }, "screens.projectSettings.states.renamed");
  };
  return (
    <section aria-label={t("screens.projectSettings.sections.name")} data-section="name">
      {owner ? (
        <>
          <TextField label={t("fields.projects_update.name.label")} value={name} onChange={setName} errorKey={errors["name"]} saved={project.name} />
          <p>
            <Button needsConnection={!io.online()} disabled={action.busy} onClick={submit}>
              {t("screens.projectSettings.actions.rename")}
            </Button>
          </p>
        </>
      ) : (
        <p data-part="name">{project.name}</p>
      )}
    </section>
  );
}

const savePlace = ({ project, action }: ProjectItemProps, github_repo: string | null, onSaved?: () => void) =>
  action.run(
    "shared_document_places.update",
    { github_repo },
    { ids: { project_id: project.project_id }, check: { version: project.version } },
    github_repo === null ? "screens.sharedDocuments.removed" : "screens.sharedDocuments.saved",
    onSaved,
  );

/** 共有文書の置き場の今の値と、設定の削除。選ぶ・変えるは、行のボタンが PlaceChoice を開く */
export function SharedDocumentsSection(props: ProjectItemProps) {
  const { t } = useI18n();
  const { project, owner, action, io } = props;
  const place = project.shared_document_repository;
  return (
    <section aria-label={t("screens.sharedDocuments.title")} data-section="shared-documents">
      <p className="nd-note">{t("screens.sharedDocuments.lead")}</p>
      <p data-part="place">{place ?? t("screens.sharedDocuments.none")}</p>
      {owner && place !== null ? (
        <>
          <p>
            <Button needsConnection={!io.online()} disabled={action.busy} onClick={() => savePlace(props, null)}>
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
export function PlaceChoice({ repositories, onSaved, ...props }: ProjectItemProps & { repositories: readonly Repository[]; onSaved: () => void }) {
  const { t } = useI18n();
  const { project, action, client, io, returnTo } = props;
  return (
    <PrivateRepositoryChoice {...{ client, io, returnTo }} teamId={project.team_id} words="screens.sharedDocuments" name="shared_document_repository" registered={repositories.map((r) => r.github_repo)}>
      {(picked) => (
        <p>
          <Button variant="primary" needsConnection={!io.online()} disabled={action.busy} onClick={() => savePlace(props, picked, onSaved)}>
            {t("screens.sharedDocuments.save")}
          </Button>
        </p>
      )}
    </PrivateRepositoryChoice>
  );
}
