import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { useCallback, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { githubSettingsPath } from "../app/github-flow.ts";
import type { FrameState, ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { documentsPath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { PendingBadge } from "../ui/pending-badge.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { unregisteredRepos } from "./local/new-session.ts";
import { availableRepositories, installationsSpec } from "./project-new-github.tsx";
import { CloudFederationSection } from "./cloud-federation.tsx";
import { SecretList } from "./secrets.tsx";
import { PaneHeading } from "./settings/settings-pane.tsx";
import { type PendingEntry, projectNameOf, ReasonField, usePendingEntry, withdrawEntry } from "./shared/decision.tsx";
import { isPlaceRefusal, PlaceList, PlaceRefusal, projectNames, useDocumentPlaces } from "./shared/document-places.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { PrivateRepositoryChoice } from "./shared/private-repository.tsx";
import { SecretNames } from "./shared/secret-names.tsx";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// 設定の「チーム」（R9）のプロジェクトの項目で開く、プロジェクトの設定。名前・リポジトリ（主・サブ）・共有文書の置き場・シークレット・クラウドの連携・割り当てたチーム・移す先と状態（web-screens.md の「決めたことと理由」）。
// オフラインでは「読めない」画面で、つながっていない端末で開いても中身を出さない。割り当てを移す・取り下げる・永久にアーカイブするは
// 確定待ちの操作で、表示したまま接続が切れたときだけ確定待ちに置ける（web-data.md の「操作の 3 つの扱い」）。
// メンバーには操作を出さず、読む項目だけを出す（決定 120）

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "projects.get" }>;
type Project = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type Transfer = NonNullable<Project["transfer"]>;
type Repository = ListRow<"repositories.list">;
type Detail = { project: Project | null; repositories: Repository[] };

const TRANSFER_STATES: Record<Transfer["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  stopping: { tone: "running", key: "screens.projectSettings.transferStates.stopping" },
  waiting: { tone: "waiting", key: "screens.projectSettings.transferStates.waiting" },
  withdrawn: { tone: "neutral", key: "screens.projectSettings.transferStates.withdrawn" },
};

const teamNameOf = (frame: FrameState, teamId: string): string => frame.teams?.find((t) => t.team_id === teamId)?.name ?? teamId;

// 確定待ちの件の取り下げ。前の知らせは押した時点で消す
function withdrawPending(io: ScreenIo, pending: PendingEntry | null, action: SettingsAction, reload: () => void): void {
  const device = io.device;
  if (pending === null || device === null) return;
  action.setNote(null);
  withdrawEntry(device, pending, () => {
    action.setNote({ key: "screens.decision.states.resultUnknown", alert: false });
    reload();
  });
}

function NameSection({ project, owner, action, online }: { project: Project; owner: boolean; action: SettingsAction; online: boolean }) {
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
      <h2>{t("screens.projectSettings.sections.name")}</h2>
      {owner ? (
        <>
          <TextField label={t("fields.projects_update.name.label")} value={name} onChange={setName} errorKey={errors["name"]} saved={project.name} />
          <p>
            <Button needsConnection={!online} disabled={action.busy} onClick={submit}>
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

type RepositoriesProps = {
  project: Project;
  repositories: readonly Repository[];
  owner: boolean;
  action: SettingsAction;
  client: RouteClient<"R9">;
  io: ScreenIo;
  returnTo: string;
};

// リポジトリの一覧と、持ち主にだけ出す足す・外す。主は外せない
function RepositoriesSection({ project, repositories, owner, action, client, io, returnTo }: RepositoriesProps) {
  const { t } = useI18n();
  const online = io.online();
  const sorted = [...repositories].sort((a, b) => Number(b.primary) - Number(a.primary));
  const [editing, setEditing] = useState<string | null>(null);
  const remove = (row: Repository) =>
    action.run("repositories.remove", {}, { ids: { repo_id: row.repo_id, project_id: project.project_id } }, "screens.projectSettings.states.removed");

  return (
    <section aria-label={t("screens.projectSettings.sections.repositories")} data-section="repositories">
      <h2>{t("screens.projectSettings.sections.repositories")}</h2>
      <ul className="nd-queue">
        {sorted.map((r) => (
          <li key={r.repo_id} className="nd-queue-row" data-repository={r.github_repo}>
            <span>{r.github_repo}</span>
            <span className="nd-note">{t(r.primary ? "screens.projectSettings.items.primary" : "screens.projectSettings.items.sub")}</span>
            <Link to={documentsPath(project.project_id, { repo: r.github_repo })}>{t("screens.projectSettings.actions.readDocuments")}</Link>
            {owner ? (
              <Button aria-expanded={editing === r.repo_id} onClick={() => setEditing(editing === r.repo_id ? null : r.repo_id)}>
                {t("screens.projectSettings.actions.documentPlaces")}
              </Button>
            ) : null}
            {owner && !r.primary ? (
              <Button needsConnection={!online} disabled={action.busy} onClick={() => remove(r)}>
                {t("screens.projectSettings.actions.remove")}
              </Button>
            ) : null}
            {editing === r.repo_id ? <DocumentPlaces repository={r} action={action} online={online} onSaved={() => setEditing(null)} /> : null}
          </li>
        ))}
      </ul>
      {owner && sorted.some((r) => !r.primary) ? <p className="nd-note">{t("screens.projectSettings.items.removeNote")}</p> : null}
      {owner ? (
        <AddRepository key={project.team_id} project={project} registered={repositories} action={action} client={client} io={io} returnTo={returnTo} />
      ) : null}
    </section>
  );
}

// 文書ビューアが読むブランチと文書の置き場（documents.md）。空のブランチは、リポジトリの既定のブランチを読む
function DocumentPlaces({ repository, action, online, onSaved }: { repository: Repository; action: SettingsAction; online: boolean; onSaved: () => void }) {
  const { t } = useI18n();
  const [branch, setBranch] = useState(repository.doc_branch ?? "");
  const [places, setPlaces] = useState(repository.doc_paths.join(", "));
  const [errors, setErrors] = useState<FieldErrors>({});
  const save = () => {
    // 末尾の / は付けても付けなくてもよい
    const paths = places.split(",").map((place) => place.trim().replace(/(?<=.)\/+$/, "")).filter((place) => place !== "");
    const values = { doc_branch: branch.trim() === "" ? null : branch.trim(), doc_paths: paths };
    const invalid = fieldErrorsOf(checkFields("repositories.update", values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    action.run("repositories.update", values, { ids: { repo_id: repository.repo_id, project_id: repository.project_id } }, "screens.projectSettings.states.documentPlacesSaved", onSaved);
  };
  return (
    <div data-part="document-places">
      <TextField label={t("fields.repositories_update.doc_branch.label")} value={branch} onChange={setBranch} errorKey={errors["doc_branch"]} saved={repository.doc_branch ?? ""} />
      <TextField label={t("fields.repositories_update.doc_paths.label")} value={places} onChange={setPlaces} errorKey={errors["doc_paths"]} saved={repository.doc_paths.join(", ")} />
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={save}>
          {t("screens.projectSettings.actions.saveDocumentPlaces")}
        </Button>
      </p>
    </div>
  );
}

// リポジトリを足す。候補は、割り当てたチームが結んだ GitHub App の導入のうち使えるものから読む（メンバーには出さないので読まない）
function AddRepository({
  project,
  registered,
  action,
  client,
  io,
  returnTo,
}: Omit<RepositoriesProps, "repositories" | "owner"> & { registered: readonly Repository[] }) {
  const { t } = useI18n();
  const online = io.online();
  const spec = useMemo(() => installationsSpec(project.team_id, returnTo), [project.team_id, returnTo]);
  const installations = useScreenRead(spec, client, io);
  const places = useDocumentPlaces(client, io, returnTo, action);
  const isPlace = (repository: string) => places.projectsOf(repository).length > 0;
  const [chosen, setRepo] = useState("");
  // 選んだ後に共有文書の置き場になったものは、選んでいないものとして扱う
  const repo = isPlace(chosen) ? "" : chosen;
  // 最後に送ったリポジトリ。断られた理由に名前を出す
  const [sent, setSent] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  useUnsaved(repo !== "");
  const candidates =
    installations.kind === "rows" || installations.kind === "empty"
      ? unregisteredRepos(availableRepositories(installations.value), [...registered.map((r) => r.github_repo), ...(project.shared_document_repository === null ? [] : [project.shared_document_repository])])
      : null;

  const add = () => {
    const values = { github_repo: repo };
    const invalid = fieldErrorsOf(checkFields("repositories.add", repo === "" ? {} : values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    setSent(repo);
    action.run("repositories.add", values, { ids: { project_id: project.project_id } }, "screens.projectSettings.states.added", () => setRepo(""));
  };

  if (installations.kind === "loading" || places.loading) return null;
  const refusal = <PlaceRefusal repositories={[sent]} places={places} />;
  if (candidates === null) {
    return (
      <>
        {refusal}
        <p className="nd-note">{t("screens.projectSettings.items.unread")}</p>
      </>
    );
  }
  if (candidates.every(isPlace)) {
    return (
      <div data-part="no-candidates">
        {refusal}
        <p className="nd-note">{t(candidates.length === 0 ? "screens.projectSettings.empty.candidates" : "screens.projectSettings.empty.places")}</p>
        {candidates.length === 0 ? null : <PlaceList repositories={candidates} places={places} />}
        <Link className="nd-link-block" to={githubSettingsPath(project.team_id)}>
          {t("screens.projectNew.actions.addRepositories")}
        </Link>
      </div>
    );
  }
  return (
    <div data-part="add">
      {refusal}
      <SelectField
        label={t("fields.repositories_add.github_repo.label")}
        value={repo}
        options={[{ value: "", label: "—" }, ...candidates.map((c) => (isPlace(c) ? { value: c, label: `${c} ・ ${t("screens.documentPlaces.of", { project: projectNames(places.projectsOf(c)) })}`, disabled: true } : { value: c, label: c }))]}
        onChange={setRepo}
      />
      {errors["github_repo"] === undefined ? null : (
        <p className="nd-error" role="alert" data-field-error="github_repo">
          {t(errors["github_repo"])}
        </p>
      )}
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={add}>
          {t("screens.projectSettings.actions.add")}
        </Button>
      </p>
    </div>
  );
}

// 共有文書の置き場。決めるのは持ち主だけ。候補は GitHub から読むので、選ぶと押してから出す
function SharedDocumentsSection({ project, repositories, owner, action, client, io, returnTo }: RepositoriesProps) {
  const { t } = useI18n();
  const [choosing, setChoosing] = useState(false);
  const place = project.shared_document_repository;
  const online = io.online();
  const save = (github_repo: string | null) =>
    action.run(
      "shared_document_places.update",
      { github_repo },
      { ids: { project_id: project.project_id }, check: { version: project.version } },
      github_repo === null ? "screens.sharedDocuments.removed" : "screens.sharedDocuments.saved",
      () => setChoosing(false),
    );
  return (
    <section aria-label={t("screens.sharedDocuments.title")} data-section="shared-documents">
      <h2>{t("screens.sharedDocuments.title")}</h2>
      <p className="nd-note">{t("screens.sharedDocuments.lead")}</p>
      <p data-part="place">{place ?? t("screens.sharedDocuments.none")}</p>
      {owner ? (
        <>
          <p>
            <Button aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
              {t(place === null ? "screens.sharedDocuments.open" : "screens.sharedDocuments.change")}
            </Button>
            {place === null ? null : (
              <Button needsConnection={!online} disabled={action.busy} onClick={() => save(null)}>
                {t("screens.sharedDocuments.remove")}
              </Button>
            )}
          </p>
          {place === null ? null : <p className="nd-note">{t("screens.sharedDocuments.keepNote")}</p>}
          {choosing ? (
            <PrivateRepositoryChoice {...{ client, io, returnTo }} teamId={project.team_id} words="screens.sharedDocuments" name="shared_document_repository" registered={repositories.map((r) => r.github_repo)}>
              {(picked) => (
                <p>
                  <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={() => save(picked)}>
                    {t("screens.sharedDocuments.save")}
                  </Button>
                </p>
              )}
            </PrivateRepositoryChoice>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

// 移すかアーカイブすると失われる、このプロジェクトのシークレット
type LostSecrets = { client: RouteClient<"R9">; io: ScreenIo; returnTo: string };
const lostSecrets = (project: Project, read: LostSecrets) => <SecretNames {...read} target={{ op: "secrets.list", item: { holder: "project", project_id: project.project_id } }} lead="screens.projectSettings.lostSecrets" />;

type AssignmentProps = {
  read: LostSecrets;
  project: Project;
  frame: FrameState;
  owner: boolean;
  action: SettingsAction;
  // プロジェクトを対象にした確定待ち（割り当てを移す・永久にアーカイブする）と、移行を対象にした確定待ち（取り下げる）
  pending: PendingEntry | null;
  withdrawalPending: PendingEntry | null;
  onWithdrawPending: (entry: PendingEntry | null) => void;
};

// 割り当てたチームと、移す先と状態。移す・取り下げるは確定待ちの操作で、つながっていなければ確定待ちに置く
function AssignmentSection({ read, project, frame, owner, action, pending, withdrawalPending, onWithdrawPending }: AssignmentProps) {
  const { t } = useI18n();
  const [to, setTo] = useState("");
  useUnsaved(to !== "");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [confirming, setConfirming] = useState<"transfer" | "withdraw" | null>(null);
  const [reason, setReason] = useState("");
  const transfer = project.transfer;
  const destinations = (frame.teams ?? []).filter((team) => team.team_id !== project.team_id);
  const locked = action.busy || action.left !== null;

  const ask = () => {
    // 選んでいない欄は値を渡さず、必須の欄の空として文言を出す
    const invalid = fieldErrorsOf(checkFields("project_transfers.create", to === "" ? {} : { to_team_id: to }));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    setConfirming("transfer");
  };
  const confirm = () => {
    setConfirming(null);
    const check = { version: project.version };
    if (confirming === "transfer") {
      action.run("project_transfers.create", { to_team_id: to }, { ids: { project_id: project.project_id }, check }, "screens.projectSettings.states.transferred");
      return;
    }
    if (transfer === null) return;
    const values = reason === "" ? {} : { reason };
    const invalid = fieldErrorsOf(checkFields("project_transfers.delete", values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setReason("");
    action.run(
      "project_transfers.delete",
      values,
      { ids: { transfer_id: transfer.transfer_id, project_id: project.project_id }, check },
      "screens.projectSettings.states.withdrawn",
    );
  };

  const state = transfer === null ? null : TRANSFER_STATES[transfer.state];
  return (
    <section aria-label={t("screens.projectSettings.sections.assignment")} data-section="assignment">
      <h2>{t("screens.projectSettings.sections.assignment")}</h2>
      <DetailList
        items={[
          { name: t("screens.projectSettings.items.team"), value: teamNameOf(frame, project.team_id) },
          { name: t("screens.projectSettings.items.transferTo"), value: transfer === null ? t("screens.projectSettings.items.noTransfer") : transfer.to_team_name },
          ...(state === null ? [] : [{ name: t("screens.projectSettings.items.transferState"), value: <StatusBadge tone={state.tone} labelKey={state.key} /> }]),
        ]}
      />
      {!owner ? null : pending !== null ? (
        <p data-part="pending">
          <PendingBadge deadline={pending.deadline} onWithdraw={() => onWithdrawPending(pending)} />
        </p>
      ) : transfer !== null ? (
        transfer.state === "withdrawn" ? null : withdrawalPending !== null ? (
          <p data-part="withdrawal-pending">
            <PendingBadge deadline={withdrawalPending.deadline} onWithdraw={() => onWithdrawPending(withdrawalPending)} />
          </p>
        ) : (
          <p>
            <Button disabled={locked} onClick={() => setConfirming("withdraw")}>
              {t("screens.projectSettings.actions.withdraw")}
            </Button>
          </p>
        )
      ) : destinations.length === 0 ? (
        <p className="nd-note">{t("screens.projectSettings.empty.teams")}</p>
      ) : (
        <div data-part="transfer">
          <SelectField
            label={t("fields.project_transfers_create.to_team_id.label")}
            value={to}
            options={[{ value: "", label: "—" }, ...destinations.map((team) => ({ value: team.team_id, label: team.name }))]}
            onChange={setTo}
          />
          {errors["to_team_id"] === undefined ? null : (
            <p className="nd-error" role="alert" data-field-error="to_team_id">
              {t(errors["to_team_id"])}
            </p>
          )}
          <p>
            <Button disabled={locked} onClick={ask}>
              {t("screens.projectSettings.actions.transfer")}
            </Button>
          </p>
        </div>
      )}
      <ConfirmDialog
        open={confirming === "transfer"}
        title={t("screens.projectSettings.transfer.title")}
        body={t("screens.projectSettings.transfer.body", { count: project.running_sessions })}
        confirmLabel={t("screens.projectSettings.actions.transfer")}
        onConfirm={confirm}
        onClose={() => setConfirming(null)}
      >
        {project.shared_document_repository === null ? null : <p data-part="lost-place">{t("screens.sharedDocuments.transferNote")}</p>}
        {project.cloud_federation?.aws || project.cloud_federation?.gcp ? <p data-part="lost-cloud">{t("screens.cloudFederation.transferNote")}</p> : null}
        {lostSecrets(project, read)}
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === "withdraw"}
        title={t("screens.projectSettings.withdraw.title")}
        body={t("screens.projectSettings.withdraw.body")}
        confirmLabel={t("screens.projectSettings.actions.withdraw")}
        onConfirm={confirm}
        onClose={() => setConfirming(null)}
      >
        <ReasonField
          id="nd-transfer-withdraw-reason"
          label={t("fields.project_transfers_delete.reason.label")}
          value={reason}
          onChange={setReason}
          errorKey={errors["reason"]}
        />
      </ConfirmDialog>
    </section>
  );
}

// 危険な操作。元に戻せない操作だけを入れ、ほかの節と枠と色で分ける（web-screens.md の「設定」）。
// 永久にアーカイブするは確定待ちの操作で、確定すると見えなくなるので最初の画面へ移る
function DangerSection({ read, project, action, locked }: { read: LostSecrets; project: Project; action: SettingsAction; locked: boolean }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [typedName, setTypedName] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const ask = () => {
    // 前に開いたときに打った名前で、確かめずに通らないようにする
    setTypedName("");
    setMismatch(false);
    setOpen(true);
  };
  const confirm = () => {
    const values = reason === "" ? {} : { reason };
    const invalid = fieldErrorsOf(checkFields("projects.archive", values));
    const wrongName = typedName.trim() !== project.name.trim();
    setMismatch(wrongName);
    setErrors(invalid ?? {});
    if (wrongName || invalid !== null) return;
    setOpen(false);
    action.run("projects.archive", values, { ids: { project_id: project.project_id }, check: { version: project.version } }, "result.confirmed", () =>
      navigate("/", { replace: true }),
    );
  };
  return (
    <section className="nd-danger" aria-label={t("screens.projectSettings.sections.danger")} data-section="danger">
      <h2>{t("screens.projectSettings.sections.danger")}</h2>
      <h3>{t("screens.projectSettings.archive.heading")}</h3>
      <p>{t("screens.projectSettings.archive.lead")}</p>
      <p>
        <Button variant="danger" disabled={locked} onClick={ask}>
          {t("screens.projectSettings.actions.archive")}
        </Button>
      </p>
      <ConfirmDialog
        open={open}
        title={t("screens.projectSettings.archive.title")}
        body={t("screens.projectSettings.archive.body", { count: project.running_sessions })}
        confirmLabel={t("screens.projectSettings.actions.archive")}
        danger
        onConfirm={confirm}
        onClose={() => setOpen(false)}
      >
        {lostSecrets(project, read)}
        <TextField
          label={t("screens.projectSettings.archive.confirmName", { name: project.name })}
          value={typedName}
          onChange={setTypedName}
          errorKey={mismatch ? "screens.projectSettings.archive.nameMismatch" : undefined}
        />
        <ReasonField id="nd-project-archive-reason" label={t("fields.projects_archive.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
      </ConfirmDialog>
    </section>
  );
}

// onChanged は、書いた後に、この設定を埋め込んだ画面の一覧（名前・アーカイブ・割り当て）を読み直す
export function ProjectSettingsScreen({ client, io, frame, params, onChanged }: RouteScreenProps<"R9"> & { onChanged?: () => void }) {
  const { t } = useI18n();
  const location = useLocation();
  const projectId = params["projectId"] ?? "";
  // 開いた項目を指す戻り先。ほかの項目を開いても読み直さないよう、検索の値はこのプロジェクトの項目のものだけにする
  const returnTo = `${location.pathname}?${new URLSearchParams({ item: "projects", project: projectId })}`;
  // プロジェクトを作るから確定して移ったときは「作りました」を出す
  const created = (location.state as { created?: unknown } | null)?.created === true;

  const spec = useMemo(
    (): ReadSpec<"R9", Detail> => ({
      reads: [
        { op: "projects.get", item: { project_id: projectId } },
        { op: "repositories.list", item: { project_id: projectId }, pages: "all" },
      ],
      projectId,
      offline: "unreadable",
      returnTo,
      select: (parts) => ({
        project: (parts["projects.get"] ?? null) as Project | null,
        // ダミーは行を絞らないので、このプロジェクトの行だけを出す
        repositories: ((parts["repositories.list"] ?? []) as Repository[]).filter((r) => r.project_id === projectId),
      }),
    }),
    [projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const reloadDetail = read.reload;
  const reload = useCallback(() => {
    reloadDetail();
    onChanged?.();
  }, [reloadDetail, onChanged]);
  const action = useSettingsAction(client, io, { returnTo, routeProjectId: projectId, failed: "screens.projectSettings.states.failed", reload });
  const onRejected = useCallback((reason: string) => action.setNote({ key: reasonKey(reason), alert: true }), [action.setNote]);
  const detail = read.kind === "rows" ? read.value : null;
  const project = detail?.project ?? null;
  const pending = usePendingEntry(io.device, projectId, reload, onRejected);
  const withdrawalPending = usePendingEntry(io.device, project?.transfer?.transfer_id ?? "", reload, onRejected);
  const owner = frame.role(project) === "owner";
  const online = io.online();

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={reloadDetail} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (detail === null || project === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    body = (
      <div data-state="rows">
        {created ? (
          <p className="nd-note" role="status" data-created="">
            {t("screens.projectSettings.states.created")}
          </p>
        ) : null}
        {/* 共有文書の置き場だからと断られた理由は、リポジトリを追加する欄が対象と次の操作を添えて出す */}
        {isPlaceRefusal(action) ? null : <ActionNotes action={action} online={online} />}
        <NameSection key={`${project.project_id}:${project.version}`} project={project} owner={owner} action={action} online={online} />
        <RepositoriesSection project={project} repositories={detail.repositories} owner={owner} action={action} client={client} io={io} returnTo={returnTo} />
        <SharedDocumentsSection project={project} repositories={detail.repositories} owner={owner} action={action} client={client} io={io} returnTo={returnTo} />
        <section aria-label={t("settings.secrets.title")} data-section="secrets">
          <h2>{t("settings.secrets.title")}</h2>
          <SecretList {...{ client, io, frame, returnTo }} holder={{ holder: "project", project_id: project.project_id }} editable={owner} />
        </section>
        {project.cloud_federation === null ? null : <CloudFederationSection project={project} federation={project.cloud_federation} owner={owner} action={action} online={online} />}
        <AssignmentSection
          read={{ client, io, returnTo }}
          project={project}
          frame={frame}
          owner={owner}
          action={action}
          pending={pending}
          withdrawalPending={withdrawalPending}
          onWithdrawPending={(entry) => withdrawPending(io, entry, action, reload)}
        />
        {owner && pending === null ? <DangerSection read={{ client, io, returnTo }} project={project} action={action} locked={action.busy || action.left !== null} /> : null}
      </div>
    );
  }

  return (
    <>
      <PaneHeading item="projects" list={t("settings.team.projects")}>
        {project?.name ?? projectNameOf(frame, projectId)}
      </PaneHeading>
      {body}
      <AskDialog action={action} />
    </>
  );
}
