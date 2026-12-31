import { DEFAULT_DOC_PATHS } from "@nd-factory/contracts/document-outline";
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { githubSettingsPath } from "../app/github-flow.ts";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { documentsPath } from "../routes/route-table.ts";
import { ComboboxOption } from "../ui/combobox-option.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { Loading } from "../ui/loading.tsx";
import { Menu, MenuGroup, MenuItem } from "../ui/menu.tsx";
import { TextField } from "../ui/text-field.tsx";
import { DocumentListLink } from "./documents/document-list-link.tsx";
import { unregisteredRepos } from "./local/new-session.ts";
import { SubPatrolsReader } from "./project-sub-patrols.tsx";
import { type ProjectDetail, type ProjectItemProps, quickOf, type Repository } from "./project-item.ts";
import { availableRepositories, installationsSpec } from "./project-new-github.tsx";
import { isPlaceRefusal, PlaceList, PlaceRefusal, projectNames, useDocumentPlaces } from "./shared/document-places.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type Change, type InstantSave, SaveField, SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { type ScreenReadView, useScreenRead } from "./shared/read.ts";
import { KeptNote } from "./shared/settings-parts.tsx";

// プロジェクトの設定の項目「リポジトリ」の行・候補の一覧と、その保存・「元に戻す」（docs/nd-factory/project-settings.md の「リポジトリの行」「保存と元に戻す」）

// 登録したリポジトリの、変えられる所。登録していなければ null
type Registered = { repo_id: string; doc_branch: string | null; doc_paths: readonly string[] } | null;

const PART = "repositories";

const registeredOf = (row: Repository | undefined): Registered => (row === undefined ? null : { repo_id: row.repo_id, doc_branch: row.doc_branch, doc_paths: row.doc_paths });
const placesOf = (state: Registered) => (state === null ? {} : { doc_branch: state.doc_branch, doc_paths: state.doc_paths });

export type RepositoryEdits = {
  save: InstantSave<Registered>;
  press(change: Pick<Change<Registered>, "target" | "next" | "call" | "done" | "undo" | "field" | "onSaved" | "origin">): void;
  /** どれかのリポジトリを送っているか */
  saving: boolean;
  /** 共有文書の置き場だからと断られたリポジトリ。断られていなければ null */
  refused: string | null;
  /** 項目の行のすぐ下に出す、保存しているところか結果。無ければ null */
  result: ReactNode;
};

/** リポジトリの追加・削除・文書の場所の保存。変えるもの 1 件はリポジトリの名前で指す。削除して戻すと repo_id が替わるためである */
export function useRepositoryEdits(client: RouteClient<"R28">, io: ScreenIo, { projectId, returnTo, read }: { projectId: string; returnTo: string; read: ScreenReadView<ProjectDetail> }): RepositoryEdits {
  const save = useInstantSave<Registered, "R28">(client, io, {
    returnTo,
    routeProjectId: projectId,
    read,
    stateOf: (target) => (read.kind === "rows" ? registeredOf(read.value.repositories.find((r) => r.github_repo === target)) : undefined),
    // リポジトリは版を持たない
    versionOf: () => null,
    confirmed: (item, after) => (after === null ? null : { ...after, repo_id: item["repo_id"] as string }),
  });
  // 最後に変えたリポジトリ
  const [target, setTarget] = useState("");
  const { note } = save;
  const saving = save.saving(target, PART);
  return {
    save,
    press: (change) => {
      setTarget(change.target);
      save.press({ ...change, part: PART, landed: (now, after) => (now === null) === (after === null) && JSON.stringify(placesOf(now)) === JSON.stringify(placesOf(after)) });
    },
    saving,
    refused: isPlaceRefusal(note?.reason) ? target : null,
    result:
      saving || note !== null ? (
        <div data-save-part={PART}>
          <SaveResult save={save} target={target} part={PART} online={io.online()} name={target} />
        </div>
      ) : null,
  };
}

const idsOf = (project_id: string, state: Registered) => ({ project_id, repo_id: state?.repo_id ?? "" });
const removeCall = (projectId: string, base: Registered) => ({ op: "repositories.remove", values: {}, ids: idsOf(projectId, base) });

type RepositoriesProps = ProjectItemProps & { repositories: readonly Repository[]; edits: RepositoryEdits; open: boolean };
type Draft = { repository: string; branch: string; places: string };

/** 行の操作（文書の場所の入力と、削除）の状態と送り方。box は、行を持つ要素 */
function useRowActions({ project, action, edits, onRemoved }: Pick<RepositoriesProps, "project" | "action" | "edits"> & { onRemoved: () => void }, box: RefObject<HTMLElement | null>) {
  const [draft, setDraft] = useState<Draft | null>(null);
  // やめた文書の場所の入力。「入力に戻る」で開き直す
  const [kept, setKept] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<Repository | null>(null);

  const edit = (next: Draft) => {
    setKept(null);
    setDraft(next);
  };
  const dotsOf = (repository: string) => [...(box.current?.querySelectorAll<HTMLElement>("[data-repository]") ?? [])].find((row) => row.dataset["repository"] === repository)?.querySelector<HTMLElement>(".nd-menu-button");
  const cancel = (from: Repository, changed: boolean) => {
    setKept(changed ? draft : null);
    setDraft(null);
    dotsOf(from.github_repo)?.focus();
  };
  const savePlaces = (row: Repository, values: { doc_branch: string | null; doc_paths: string[] }) => {
    const origin = dotsOf(row.github_repo);
    action.setNote(null);
    edits.press({
      target: row.github_repo,
      next: (now) => (now === null ? null : { ...now, ...values }),
      call: (after, base) => ({ op: "repositories.update", values: placesOf(after), ids: idsOf(project.project_id, base) }),
      done: "screens.projectSettings.states.documentPlacesSaved",
      undo: { done: "screens.projectSettings.states.documentPlacesUndone" },
      field: true,
      onSaved: () => {
        setDraft((now) => (now?.repository === row.github_repo ? null : now));
        origin?.focus();
      },
      ...(origin == null ? {} : { origin }),
    });
  };
  // returnable は、本人が 1 人で戻せるか。戻せなければ「元に戻す」を出さない
  const remove = (row: Repository, returnable: boolean) => {
    setRemoving(null);
    action.setNote(null);
    edits.press({
      target: row.github_repo,
      next: () => null,
      call: (_after, base) => removeCall(project.project_id, base),
      done: "screens.projectSettings.states.removed",
      ...(returnable
        ? {
            undo: {
              done: "screens.projectSettings.states.removeUndone",
              back: (before) => ({ op: "repositories.add", values: { github_repo: row.github_repo, ...placesOf(before) }, ids: { project_id: project.project_id } }),
            },
          }
        : {}),
      onSaved: onRemoved,
      ...quickOf(box.current),
    });
  };
  return { draft, setDraft, kept, removing, setRemoving, edit, cancel, savePlaces, remove };
}

/** リポジトリの行。メインを先に置く。オーナーには「⋯」に文書の場所の変更と、サブの削除を入れる。追加は、行のボタンが AddRepository を開く。
 * open は項目を開いているか。サブの巡回は、開いている間だけ読む */
export function RepositoriesSection({ repositories, onRemoved, ...props }: RepositoriesProps & { onRemoved: () => void }) {
  const { t } = useI18n();
  const { project, owner, action, io, edits, client, returnTo, open } = props;
  const box = useRef<HTMLElement>(null);
  const sorted = [...repositories].sort((a, b) => Number(b.primary) - Number(a.primary));
  const actions = useRowActions({ project, action, edits, onRemoved }, box);
  // 「⋯」を開いたか。本人の導入は GitHub に聞くので、開くまで読まない
  const [asked, setAsked] = useState(false);

  // patrolOf は、サブの行の下に出す巡回
  const listOf = (patrolOf: (repository: string) => ReactNode) => (
    <ul className="nd-repositories">
      {sorted.map((r) => (
        <RepositoryRow key={r.repo_id} repository={r} projectId={project.project_id} owner={owner} online={io.online()} saving={edits.saving} actions={actions} onMenu={() => setAsked(true)} patrol={r.primary ? null : patrolOf(r.github_repo)} />
      ))}
    </ul>
  );
  const main = sorted[0];

  return (
    <section ref={box} aria-label={t("screens.projectSettings.sections.repositories")} data-section="repositories">
      {open && main?.primary === true && sorted.length > 1 ? (
        <SubPatrolsReader
          projectId={project.project_id}
          main={main.github_repo}
          owner={owner}
          client={client}
          io={io}
          returnTo={returnTo}
          savingOthers={edits.saving}
          onPress={() => {
            action.setNote(null);
            edits.save.clear();
          }}
        >
          {({ note, rowOf }) => (
            <>
              {note}
              {listOf(rowOf)}
            </>
          )}
        </SubPatrolsReader>
      ) : (
        listOf(() => null)
      )}
      {asked ? <RemoveCheck key={project.team_id} {...props} removing={actions.removing} onRemove={actions.remove} onClose={() => actions.setRemoving(null)} /> : null}
      {owner || sorted.some((r) => !r.primary) ? <p className="nd-note">{t("screens.projectSettings.items.subNote")}</p> : null}
      {owner && sorted.some((r) => !r.primary) ? <p className="nd-note">{t("screens.projectSettings.items.removeNote")}</p> : null}
    </section>
  );
}

type RepositoryRowProps = {
  repository: Repository;
  projectId: string;
  owner: boolean;
  online: boolean;
  /** どれかのリポジトリを送っているか */
  saving: boolean;
  actions: ReturnType<typeof useRowActions>;
  /** 「⋯」を開いた */
  onMenu: () => void;
  /** 行の下に出す、サブの巡回 */
  patrol: ReactNode;
};

function RepositoryRow({ repository: r, projectId, owner, online, saving, actions, onMenu, patrol }: RepositoryRowProps) {
  const { t } = useI18n();
  const { draft, kept, removing } = actions;
  return (
    <li className="nd-repository" data-repository={r.github_repo}>
      <span className="nd-repository-kind" data-primary={r.primary}>
        {t(r.primary ? "screens.projectSettings.items.primary" : "screens.projectSettings.items.sub")}
      </span>
      <span className="nd-repository-name">
        <strong>{r.github_repo}</strong>
        <small className="nd-note" data-part="document-location">
          {t("screens.projectSettings.items.documentsAt", { places: `${r.doc_branch === null ? "" : `${r.doc_branch}: `}${r.doc_paths.join(", ")}` })}
        </small>
      </span>
      <DocumentListLink className="nd-repository-read" to={documentsPath(projectId, { repo: r.github_repo })}>
        {t("screens.projectSettings.actions.readDocuments")}
      </DocumentListLink>
      {owner ? (
        <Menu label="⋯" name={t("screens.projectSettings.actions.more", { name: r.github_repo })} closeOutside>
          {(close) => (
            <RowMenu
              onShown={onMenu}
              onEdit={() => {
                close();
                actions.edit({ repository: r.github_repo, branch: r.doc_branch ?? "", places: r.doc_paths.join(", ") });
              }}
              onRemove={
                r.primary
                  ? null
                  : () => {
                      close();
                      actions.setRemoving(r);
                    }
              }
              online={online}
              busy={saving || removing !== null}
            />
          )}
        </Menu>
      ) : null}
      {patrol}
      {owner && draft?.repository === r.github_repo ? (
        <DocumentPlaces key={r.repo_id} repository={r} draft={draft} onDraft={actions.setDraft} busy={saving} online={online} onSave={(values) => actions.savePlaces(r, values)} onCancel={(changed) => actions.cancel(r, changed)} />
      ) : null}
      {kept?.repository === r.github_repo ? <KeptNote onRestore={() => actions.edit(kept)} /> : null}
    </li>
  );
}

type RowMenuProps = { onShown: () => void; onEdit: () => void; onRemove: (() => void) | null; online: boolean; busy: boolean };

// 「⋯」の中身。メインには削除を出さない（onRemove が null）
function RowMenu({ onShown, onEdit, onRemove, online, busy }: RowMenuProps) {
  const { t } = useI18n();
  // 開いたときの 1 度だけ知らせる
  useEffect(onShown, []);
  return (
    <MenuGroup>
      <MenuItem icon="edit" disabled={busy} onSelect={onEdit}>
        {t("screens.projectSettings.actions.documentPlaces")}
      </MenuItem>
      {onRemove === null ? null : (
        <MenuItem icon="trash" disabled={busy} reason={online ? null : t("common.needsConnection")} onSelect={onRemove}>
          {t("screens.projectSettings.actions.remove")}
        </MenuItem>
      )}
    </MenuGroup>
  );
}

type RemoveCheckProps = ProjectItemProps & { removing: Repository | null; onRemove: (row: Repository, returnable: boolean) => void; onClose: () => void };

// 削除するリポジトリを、本人が 1 人で戻せるかを見る。追加できるのは本人の導入で許したものだけなので、そこに無いか、導入を読めなければ確認を出す
function RemoveCheck({ project, client, io, returnTo, removing, onRemove, onClose }: RemoveCheckProps) {
  const { t } = useI18n();
  const spec = useMemo(() => installationsSpec<"R28">(project.team_id, returnTo), [project.team_id, returnTo]);
  const installations = useScreenRead(spec, client, io);
  const loading = installations.kind === "loading";
  const allowed = installations.kind === "rows" || installations.kind === "empty" ? availableRepositories(installations.value) : null;
  const returnable = removing !== null && allowed !== null && unregisteredRepos([removing.github_repo], allowed).length === 0;
  useEffect(() => {
    if (removing !== null && returnable) onRemove(removing, true);
  });
  if (removing === null || returnable) return null;
  if (loading) return <Loading />;
  return (
    <ConfirmDialog
      reason="needs_others"
      open
      title={t("screens.projectSettings.remove.title", { name: removing.github_repo })}
      body={t(allowed === null ? "screens.projectSettings.remove.unread" : "screens.projectSettings.remove.notLinked")}
      confirmLabel={t("screens.projectSettings.actions.remove")}
      onConfirm={() => onRemove(removing, false)}
      onClose={onClose}
    />
  );
}

type DocumentPlacesProps = {
  repository: Repository;
  draft: Draft;
  onDraft: (draft: Draft) => void;
  busy: boolean;
  online: boolean;
  onSave: (values: { doc_branch: string | null; doc_paths: string[] }) => void;
  onCancel: (changed: boolean) => void;
};

// 文書ビューアが読むブランチと文書の置き場（documents.md）。空のブランチは、リポジトリの既定のブランチを読む
function DocumentPlaces({ repository, draft, onDraft, busy, online, onSave, onCancel }: DocumentPlacesProps) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const saved = { branch: repository.doc_branch ?? "", places: repository.doc_paths.join(", ") };
  const changed = draft.branch !== saved.branch || draft.places !== saved.places;
  useEffect(() => box.current?.querySelector("input")?.focus(), []);
  const save = () => {
    // 末尾の / は付けても付けなくてもよい
    const paths = draft.places.split(",").map((place) => place.trim().replace(/(?<=.)\/+$/, "")).filter((place) => place !== "");
    const values = { doc_branch: draft.branch.trim() === "" ? null : draft.branch.trim(), doc_paths: paths };
    const invalid = fieldErrorsOf(checkFields("repositories.update", values));
    setErrors(invalid ?? {});
    if (invalid === null) onSave(values);
  };
  return (
    <div ref={box} className="nd-repository-below" data-part="document-places">
      <SaveField label="screens.projectSettings.actions.saveDocumentPlaces" ready={changed} busy={busy} online={online} onSave={save} onCancel={() => onCancel(changed)}>
        <TextField label={t("fields.repositories_update.doc_branch.label")} value={draft.branch} onChange={(branch) => onDraft({ ...draft, branch })} errorKey={errors["doc_branch"]} saved={saved.branch} />
        <TextField label={t("fields.repositories_update.doc_paths.label")} value={draft.places} onChange={(places) => onDraft({ ...draft, places })} errorKey={errors["doc_paths"]} saved={saved.places} />
      </SaveField>
    </div>
  );
}

/** 追加するリポジトリの候補。割り当てたチームが結んだ GitHub App の導入のうち使えるものから、行のボタンを押したときに読む。選ぶとすぐ追加する */
export function AddRepository({ project, registered, action, client, io, returnTo, edits, onSaved }: ProjectItemProps & { registered: readonly Repository[]; edits: RepositoryEdits; onSaved: () => void }) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const online = io.online();
  const spec = useMemo(() => installationsSpec<"R28">(project.team_id, returnTo), [project.team_id, returnTo]);
  const installations = useScreenRead(spec, client, io);
  const places = useDocumentPlaces(client, io, returnTo, edits.refused !== null);
  const isPlace = (repository: string) => places.projectsOf(repository).length > 0;
  const candidates =
    installations.kind === "rows" || installations.kind === "empty"
      ? unregisteredRepos(availableRepositories(installations.value), [...registered.map((r) => r.github_repo), ...(project.shared_document_repository === null ? [] : [project.shared_document_repository])])
      : null;

  const add = (github_repo: string) => {
    action.setNote(null);
    edits.press({
      target: github_repo,
      next: () => ({ repo_id: "", doc_branch: null, doc_paths: DEFAULT_DOC_PATHS }),
      call: () => ({ op: "repositories.add", values: { github_repo }, ids: { project_id: project.project_id } }),
      done: "screens.projectSettings.states.added",
      undo: { done: "screens.projectSettings.states.addUndone", back: (_before, base) => removeCall(project.project_id, base) },
      onSaved,
      ...quickOf(box.current),
    });
  };

  if (installations.kind === "loading" || places.loading) return <Loading />;
  const refusal = <PlaceRefusal repositories={edits.refused === null ? [] : [edits.refused]} places={places} />;
  if (candidates === null) {
    return (
      <>
        {refusal}
        <p className="nd-note">{t("screens.projectSettings.items.unread")}</p>
      </>
    );
  }
  const connect = (
    <Link className="nd-link-block" to={githubSettingsPath(project.team_id, returnTo)}>
      {t("screens.projectNew.actions.addRepositories")}
    </Link>
  );
  if (candidates.every(isPlace)) {
    return (
      <div data-part="no-candidates">
        {refusal}
        <p className="nd-note">{t(candidates.length === 0 ? "screens.projectSettings.empty.candidates" : "screens.projectSettings.empty.places")}</p>
        {candidates.length === 0 ? null : <PlaceList repositories={candidates} places={places} />}
        {connect}
      </div>
    );
  }
  return (
    <div ref={box} data-part="add">
      {refusal}
      <p className="nd-note">{t("screens.projectSettings.items.subNote")}</p>
      <p className="nd-note">{t(online ? "screens.projectSettings.items.addNote" : "common.needsConnection")}</p>
      <CandidateList
        candidates={candidates}
        blockedBy={(repository) => (isPlace(repository) ? t("screens.documentPlaces.of", { project: projectNames(places.projectsOf(repository)) }) : null)}
        disabled={edits.saving || !online}
        onPick={add}
      />
      {connect}
    </div>
  );
}

type CandidateListProps = { candidates: readonly string[]; blockedBy: (repository: string) => string | null; disabled: boolean; onPick: (repository: string) => void };

// 候補の一覧（ARIA の combobox の形）。矢印キーは行を移るだけで、押すか Enter で選ぶ。移るまではどの行も選んでおかず、開いてすぐの Enter で追加しない
function CandidateList({ candidates, blockedBy, disabled, onPick }: CandidateListProps) {
  const { t } = useI18n();
  const id = useId();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const shown = candidates.filter((name) => name.toLowerCase().includes(query.trim().toLowerCase()));
  const at = picked === null ? -1 : shown.indexOf(picked);
  const optionId = (index: number) => `${id}-${index}`;
  const pick = (name: string) => {
    if (!disabled && blockedBy(name) === null) onPick(name);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // 変換中のキーは、変換の候補を選ぶのに使う（search-command.tsx と同じ）
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? at + 1 : Math.max(at, 0) - 1;
      setPicked(shown.at(next % Math.max(shown.length, 1)) ?? null);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const current = shown[at];
      if (current !== undefined) pick(current);
    }
  };
  return (
    <div className="nd-field">
      <label htmlFor={`${id}-input`}>{t("fields.repositories_add.github_repo.label")}</label>
      <input
        id={`${id}-input`}
        type="text"
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        aria-autocomplete="list"
        aria-expanded={shown.length > 0}
        aria-controls={`${id}-list`}
        aria-activedescendant={at < 0 ? undefined : optionId(at)}
        placeholder={t("screens.projectSettings.items.filter")}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setPicked(null);
        }}
        onKeyDown={onKeyDown}
      />
      <div id={`${id}-list`} className="nd-candidates" role="listbox" aria-label={t("fields.repositories_add.github_repo.label")}>
        {shown.map((name, index) => {
          const reason = blockedBy(name);
          return (
            <ComboboxOption key={name} id={optionId(index)} selected={index === at} disabled={disabled || reason !== null} onPick={() => pick(name)} data-candidate={name}>
              <span>{name}</span>
              {reason === null ? null : <span className="nd-note">{reason}</span>}
            </ComboboxOption>
          );
        })}
      </div>
      {shown.length === 0 ? (
        <p className="nd-note" role="status">
          {t("screens.projectSettings.empty.filtered")}
        </p>
      ) : null}
    </div>
  );
}
