import { type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { githubSettingsPath } from "../app/github-flow.ts";
import type { FrameState, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { documentsPath, projectSettingsPath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { PendingBadge } from "../ui/pending-badge.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { FieldAlert, TextField } from "../ui/text-field.tsx";
import { unregisteredRepos } from "./local/new-session.ts";
import { NewSessionDialog, type NewSessionDraft, NewSessionDraftContext } from "./local/new-session-dialog.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { availableRepositories, installationsSpec } from "./project-new-github.tsx";
import { CloudFederationSection } from "./cloud-federation.tsx";
import type { Project, ProjectDetail, ProjectItemProps, Repository } from "./project-item.ts";
import { NameSection, PlaceChoice, SharedDocumentsSection, useNamePlace } from "./project-name-place.tsx";
import { NeedPanel, PROJECT_ITEMS, type ProjectItemId, type RowFacts, rowSummaries, TRANSFER_STATES } from "./project-rows.tsx";
import { SessionImageSection } from "./project-session-image.tsx";
import type { Secret } from "./secret-parts.tsx";
import { type SecretAsk, SecretList } from "./secrets.tsx";
import { type SettingsItem, SettingsFrame, useOpenItem } from "./settings/settings-frame.tsx";
import { PaneHeading, usePaneFocus } from "./settings/settings-pane.tsx";
import { DocumentListLink } from "./documents/document-list-link.tsx";
import { type PendingEntry, projectNameOf, ReasonField, usePendingEntry, withdrawEntry } from "./shared/decision.tsx";
import { isPlaceRefusal, PlaceList, PlaceRefusal, projectNames, useDocumentPlaces } from "./shared/document-places.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { SecretNames } from "./shared/secret-names.tsx";
import { ActionNotes, AskDialog, KeptNote } from "./shared/settings-parts.tsx";

// プロジェクトの設定（R28）。8 つの項目の行と、足りないものの欄（docs/nd-factory/project-settings.md の「項目の行」）。項目は 1 つだけ開き、よくする操作は行のボタンから始める。
// オフラインでは「読めない」ページで、つながっていない端末で開いても中身を出さない。割り当てを移す・取り下げる・永久にアーカイブするは
// 確定待ちの操作で、表示したまま接続が切れたときだけ確定待ちに置ける（web-data.md の「操作の 3 つの扱い」）。
// メンバーには操作を出さず、読む項目だけを出す（決定 120）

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

// リポジトリの一覧と、持ち主にだけ出す文書の場所・外す。主は外せない。足すのは、行のボタンが AddRepository を開く
function RepositoriesSection({ project, repositories, owner, action, io }: ProjectItemProps & { repositories: readonly Repository[] }) {
  const { t } = useI18n();
  const online = io.online();
  const sorted = [...repositories].sort((a, b) => Number(b.primary) - Number(a.primary));
  const [editing, setEditing] = useState<string | null>(null);
  const remove = (row: Repository) =>
    action.run("repositories.remove", {}, { ids: { repo_id: row.repo_id, project_id: project.project_id } }, "screens.projectSettings.states.removed");

  return (
    <section aria-label={t("screens.projectSettings.sections.repositories")} data-section="repositories">
      <ul className="nd-queue">
        {sorted.map((r) => (
          <li key={r.repo_id} className="nd-queue-row" data-repository={r.github_repo}>
            <span>{r.github_repo}</span>
            <span className="nd-note">{t(r.primary ? "screens.projectSettings.items.primary" : "screens.projectSettings.items.sub")}</span>
            <DocumentListLink to={documentsPath(project.project_id, { repo: r.github_repo })}>{t("screens.projectSettings.actions.readDocuments")}</DocumentListLink>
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
      {owner || sorted.some((r) => !r.primary) ? <p className="nd-note">{t("screens.projectSettings.items.subNote")}</p> : null}
      {owner && sorted.some((r) => !r.primary) ? <p className="nd-note">{t("screens.projectSettings.items.removeNote")}</p> : null}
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

// リポジトリを足す欄。候補は、割り当てたチームが結んだ GitHub App の導入のうち使えるものから、行のボタンを押したときに読む
function AddRepository({ project, registered, action, client, io, returnTo }: ProjectItemProps & { registered: readonly Repository[] }) {
  const { t } = useI18n();
  const online = io.online();
  const spec = useMemo(() => installationsSpec<"R28">(project.team_id, returnTo), [project.team_id, returnTo]);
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

  // 選んだら足す。外せば戻るので、「追加」を挟まない（fewer-actions.md の T4）
  const add = (next: string) => {
    setRepo(next);
    if (next === "") return;
    const values = { github_repo: next };
    const invalid = fieldErrorsOf(checkFields("repositories.add", values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    setSent(next);
    action.run("repositories.add", values, { ids: { project_id: project.project_id } }, "screens.projectSettings.states.added", () => setRepo(""));
  };

  if (installations.kind === "loading" || places.loading) return <Loading />;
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
      <p className="nd-note">{t("screens.projectSettings.items.subNote")}</p>
      <SelectField
        label={t("fields.repositories_add.github_repo.label")}
        value={repo}
        options={[{ value: "", label: "—" }, ...candidates.map((c) => (isPlace(c) ? { value: c, label: `${c} ・ ${t("screens.documentPlaces.of", { project: projectNames(places.projectsOf(c)) })}`, disabled: true } : { value: c, label: c }))]}
        onChange={add}
        disabled={action.busy || !online}
      />
      <FieldAlert field="github_repo" errorKey={errors["github_repo"]} />
      <p className="nd-note">{t(online ? "screens.projectSettings.items.addNote" : "common.needsConnection")}</p>
    </div>
  );
}

// 移すかアーカイブすると失われる、このプロジェクトのシークレット
type LostSecrets = { client: RouteClient<"R28">; io: ScreenIo; returnTo: string };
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
  const [confirming, setConfirming] = useState(false);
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
    setConfirming(true);
  };
  const confirm = () => {
    setConfirming(false);
    action.run("project_transfers.create", { to_team_id: to }, { ids: { project_id: project.project_id }, check: { version: project.version } }, "screens.projectSettings.states.transferred");
  };
  // 取り消しは、もう一度頼めば戻せるので、確かめずにすぐ行う。止めたセッションが止まったままなのは、ボタンの横に書く（確認の一覧の 9）
  const withdraw = () => {
    if (transfer === null) return;
    action.run(
      "project_transfers.delete",
      {},
      { ids: { transfer_id: transfer.transfer_id, project_id: project.project_id }, check: { version: project.version } },
      "screens.projectSettings.states.withdrawn",
    );
  };

  const state = transfer === null ? null : TRANSFER_STATES[transfer.state];
  return (
    <section aria-label={t("screens.projectSettings.sections.assignment")} data-section="assignment">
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
            <Button disabled={locked} onClick={withdraw}>
              {t("screens.projectSettings.actions.withdraw")}
            </Button>{" "}
            <span className="nd-note" data-part="withdraw-note">
              {t("screens.projectSettings.withdraw.note")}
            </span>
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
          <FieldAlert field="to_team_id" errorKey={errors["to_team_id"]} />
          <p>
            <Button disabled={locked} onClick={ask}>
              {t("screens.projectSettings.actions.transfer")}
            </Button>
          </p>
        </div>
      )}
      <ConfirmDialog
        reason="needs_others"
        open={confirming}
        title={t("screens.projectSettings.transfer.title")}
        body={t("screens.projectSettings.transfer.body", { count: project.running_sessions })}
        confirmLabel={t("screens.projectSettings.actions.transfer")}
        onConfirm={confirm}
        onClose={() => setConfirming(false)}
      >
        {project.shared_document_repository === null ? null : <p data-part="lost-place">{t("screens.sharedDocuments.transferNote")}</p>}
        {project.cloud_federation?.aws || project.cloud_federation?.gcp ? <p data-part="lost-cloud">{t("screens.cloudFederation.transferNote")}</p> : null}
        {lostSecrets(project, read)}
      </ConfirmDialog>
    </section>
  );
}

// 危険な操作。元に戻せない操作だけを入れ、ほかの操作と枠と色で分ける（web-settings.md の「設定」）。
// 永久にアーカイブするは確定待ちの操作で、確定すると見えなくなるので最初のページへ移る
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
      <h3>{t("screens.projectSettings.archive.heading")}</h3>
      <p>{t("screens.projectSettings.archive.lead")}</p>
      <p>
        <Button variant="danger" disabled={locked} onClick={ask}>
          {t("screens.projectSettings.actions.archive")}
        </Button>
      </p>
      <ConfirmDialog
        reason="lost"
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

// 「新しいセッション」からこの設定を開いたときに残した書きかけへ戻る知らせ。押すと、このページの上で同じ入力のダイアログを開き直す
function KeptNewSession({ projectId, frame }: { projectId: string; frame: FrameState }) {
  const [kept, setKept] = useContext(NewSessionDraftContext);
  const feed = useContext(SessionFeedContext);
  const [restoring, setRestoring] = useState<NewSessionDraft | null>(null);
  const restore = () => {
    setRestoring(kept);
    setKept(null);
  };
  return (
    <>
      {kept?.projectId === projectId ? <KeptNote bodyKey="settings.kept.newSession" onRestore={restore} /> : null}
      {restoring === null ? null : (
        <NewSessionDialog open onClose={() => setRestoring(null)} feed={feed} teamId={restoring.teamId} owned={(frame.teams ?? []).filter((team) => team.my_role === "owner")} draft={restoring} />
      )}
    </>
  );
}

// 行のボタンが、項目を開かずに行のすぐ下に出す欄
type Choice = "repositories" | "shared-documents";
// 次に描いたらフォーカスを移す所。opened は、その項目が開くのを待つとき。無ければ、押した所が消えてフォーカスを失ったときだけ移す
type Goal = { at: string; opened?: ProjectItemId };

export function ProjectSettingsScreen({ client, io, frame, params, list }: RouteScreenProps<"R28"> & { list: string }) {
  const { t } = useI18n();
  const location = useLocation();
  const projectId = params["projectId"] ?? "";
  // 戻り先。ほかの項目を開いても読み直さないよう、今の URL の検索の値は入れない
  const returnTo = projectSettingsPath(projectId);
  const visit = location.state as { fromList?: unknown; created?: unknown } | null;
  // プロジェクトを作るから確定して移ったときは「作りました」を出す
  const created = visit?.created === true;
  // 一覧から開いたときと、作った後は、見出しへフォーカスを移す
  const heading = usePaneFocus(projectId, visit?.fromList === true || created ? null : projectId);

  const spec = useMemo(
    (): ReadSpec<"R28", ProjectDetail> => ({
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
  const reload = read.reload;
  const action = useSettingsAction(client, io, { returnTo, routeProjectId: projectId, failed: "screens.projectSettings.states.failed", reload });
  const { setNote } = action;
  const edits = useNamePlace(client, io, { projectId, returnTo, read });
  // 最後に変えた項目。結果をその行のすぐ下に出す
  const [changed, setChanged] = useState<ProjectItemId>("assignment");
  const actionAt = (item: ProjectItemId): SettingsAction => ({
    ...action,
    run: (...args) => {
      setChanged(item);
      edits.save.clear();
      action.run(...args);
    },
    setNote: (note) => {
      setChanged(item);
      edits.save.clear();
      setNote(note);
    },
  });
  // 確定待ちの件が後の送信で拒まれた理由は、確定待ちを出していた項目「所属チーム」に出す
  const onRejected = useCallback(
    (reason: string) => {
      setChanged("assignment");
      setNote({ key: reasonKey(reason), alert: true });
    },
    [setNote],
  );
  const detail = read.kind === "rows" ? read.value : null;
  const { project } = edits;
  const pending = usePendingEntry(io.device, projectId, reload, onRejected);
  const withdrawalPending = usePendingEntry(io.device, project?.transfer?.transfer_id ?? "", reload, onRejected);
  const role = frame.role(project);
  const owner = role === "owner";
  const online = io.online();

  // 項目の中で読むものを、行の印と今の値と、足りないものの欄に使う
  const [secrets, setSecrets] = useState<readonly Secret[] | null>(null);
  const [imagePull, setImagePull] = useState<RowFacts["imagePull"]>(null);
  const { open, show } = useOpenItem(true);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [asked, setAsked] = useState<SecretAsk | null>(null);
  const [goal, setGoal] = useState<Goal | null>(null);
  // 開く項目が替わったら、行の下の欄と、前の項目の結果を消す
  useEffect(() => {
    setChoice(null);
    setAsked(null);
    setNote(null);
    edits.save.clear();
  }, [open, setNote]);
  useEffect(() => {
    if (goal === null || (goal.opened !== undefined && goal.opened !== open)) return;
    setGoal(null);
    if (goal.opened === undefined && document.activeElement !== null && document.activeElement !== document.body) return;
    heading.current?.closest("[data-settings]")?.querySelector<HTMLElement>(goal.at)?.focus();
  }, [goal, open, heading]);

  const openItem = (item: ProjectItemId) => {
    show(item);
    setGoal({ at: `[data-item="${item}"] .nd-settings-head`, opened: item });
  };
  const editName = (text: string) => {
    show("name");
    edits.editName(text);
    setGoal({ at: '[data-item="name"] .nd-settings-body input', opened: "name" });
  };
  // 登録の欄か、値の無いシークレットの値の欄を開く。フォーカスは、欄を開いたシークレットの一覧が移す
  const askSecret = (secretId: string | null) => {
    setAsked({ secretId });
    show("secrets");
  };
  // 欄を閉じると押した所が消えるので、行のボタンへ移す
  const focusQuick = (item: ProjectItemId) => setGoal({ at: `[data-item="${item}"] [data-part="quick"] button` });
  const toggleChoice = (next: Choice) => setChoice(choice === next ? null : next);

  let notice: ReactNode = null;
  let items: readonly SettingsItem[] = [];
  let body: ReactNode = null;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={reload} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (detail === null || project === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    const { repositories } = detail;
    const primary = repositories.find((r) => r.primary);
    const summaries = rowSummaries(t, { project, repositories, teamName: teamNameOf(frame, project.team_id), secrets, imagePull, pending: pending !== null || withdrawalPending !== null });
    const propsAt = (item: ProjectItemId): ProjectItemProps => ({ project, owner, action: actionAt(item), client, io, returnTo, read });
    const lost: LostSecrets = { client, io, returnTo };
    // クラウドの連携も同じプロジェクトの版で送る。名前か置き場を送っている間は止め、前の結果と「元に戻す」を消させる
    const sendingEdits = edits.save.saving(projectId, "name") || edits.save.saving(projectId, "shared-documents");
    const cloudAction: SettingsAction = { ...actionAt("cloud-federation"), busy: action.busy || sendingEdits };

    const bodies: Readonly<Record<ProjectItemId, ReactNode>> = {
      repositories: <RepositoriesSection {...propsAt("repositories")} repositories={repositories} />,
      secrets: (
        <section aria-label={t("settings.secrets.title")} data-section="secrets">
          <SecretList {...{ client, io, frame, returnTo }} holder={{ holder: "project", project_id: project.project_id }} editable={owner} onList={setSecrets} ask={open === "secrets" ? asked : null} />
        </section>
      ),
      "shared-documents": <SharedDocumentsSection {...propsAt("shared-documents")} edits={edits} />,
      "session-image": owner && primary !== undefined ? <SessionImageSection projectId={project.project_id} repository={primary.github_repo} client={client} io={io} returnTo={returnTo} onPull={setImagePull} /> : null,
      "cloud-federation": project.cloud_federation === null ? null : <CloudFederationSection key={project.project_id} {...propsAt("cloud-federation")} action={cloudAction} federation={project.cloud_federation} open={open === "cloud-federation"} />,
      name: <NameSection {...propsAt("name")} edits={edits} onOpen={editName} onClosed={() => focusQuick("name")} />,
      assignment: (
        <AssignmentSection
          read={lost}
          project={project}
          frame={frame}
          owner={owner}
          action={actionAt("assignment")}
          pending={pending}
          withdrawalPending={withdrawalPending}
          onWithdrawPending={(entry) => withdrawPending(io, entry, actionAt("assignment"), reload)}
        />
      ),
      danger: owner && pending === null ? <DangerSection read={lost} project={project} action={actionAt("danger")} locked={action.busy || action.left !== null} /> : null,
    };
    const place = project.shared_document_repository;
    const quicks: Readonly<Partial<Record<ProjectItemId, ReactNode>>> = {
      repositories: (
        <Button aria-label={t("screens.projectSettings.actions.addOf")} aria-expanded={choice === "repositories"} onClick={() => toggleChoice("repositories")}>
          {t("screens.projectSettings.actions.add")}
        </Button>
      ),
      secrets: (
        <Button aria-label={t("screens.secrets.add")} needsConnection={!online} disabled={secrets === null} onClick={() => askSecret(null)}>
          {t("screens.secrets.create")}
        </Button>
      ),
      "shared-documents": (
        <Button aria-label={t(place === null ? "screens.sharedDocuments.openOf" : "screens.sharedDocuments.changeOf")} aria-expanded={choice === "shared-documents"} onClick={() => toggleChoice("shared-documents")}>
          {t(place === null ? "screens.sharedDocuments.open" : "screens.sharedDocuments.change")}
        </Button>
      ),
      name: (
        <Button aria-label={t("screens.projectSettings.actions.editName")} onClick={() => editName(project.name)}>
          {t("screens.projectSettings.actions.edit")}
        </Button>
      ),
    };
    const choices: Readonly<Record<Choice, () => ReactNode>> = {
      repositories: () => <AddRepository key={project.team_id} {...propsAt("repositories")} registered={repositories} />,
      "shared-documents": () => (
        <PlaceChoice
          {...propsAt("shared-documents")}
          edits={edits}
          repositories={repositories}
          onSaved={() => {
            setChoice(null);
            focusQuick("shared-documents");
          }}
        />
      ),
    };
    const belowOf = (item: ProjectItemId): ReactNode => {
      const chosen = owner && choice === item ? choices[choice]() : null;
      // 共有文書の置き場だからと断られた理由は、リポジトリを追加する欄が対象と次の操作を添えて出す
      const noted = changed === item && (action.note !== null || action.left !== null) && !(chosen !== null && isPlaceRefusal(action));
      const saved = edits.resultAt(item);
      return chosen === null && !noted && saved === null ? null : (
        <>
          {chosen}
          {noted ? <ActionNotes action={action} online={online} /> : null}
          {saved}
        </>
      );
    };

    const shown = (Object.keys(PROJECT_ITEMS) as ProjectItemId[]).filter((item) => bodies[item] !== null);
    items = shown.map((item) => ({ id: item, title: PROJECT_ITEMS[item], ...summaries[item], body: bodies[item], quick: owner ? quicks[item] : undefined, below: belowOf(item) }));
    notice = (
      <div data-state="rows">
        {created ? (
          <p className="nd-note" role="status" data-created="">
            {t("screens.projectSettings.states.created")}
          </p>
        ) : null}
        {owner ? (
          <NeedPanel shown={shown} summaries={summaries} secrets={secrets} onOpen={(item) => (item === "secrets" ? askSecret(null) : openItem(item))} onPutValue={askSecret} />
        ) : (
          <p className="nd-note" role="note" data-part="owner-only">
            {t("settings.team.ownerOnly")}
          </p>
        )}
      </div>
    );
  }

  const teamId = project?.team_id ?? frame.projectTeams?.get(projectId);
  return (
    <>
      <SettingsFrame
        tab="projects"
        {...(teamId === undefined ? {} : { teamId })}
        detail
        notice={
          <>
            <div ref={heading} className="nd-project-heading">
              <PaneHeading to={list} opened={projectId} list={t("settings.team.projects")}>
                {project?.name ?? projectNameOf(frame, projectId)}
              </PaneHeading>
              {project === null ? null : (
                <p className="nd-note" data-part="project-team">
                  {teamNameOf(frame, project.team_id)} ・ {t(owner ? "settings.team.roles.owner" : "settings.team.roles.member")}
                </p>
              )}
            </div>
            <KeptNewSession projectId={projectId} frame={frame} />
            {notice}
          </>
        }
        items={items}
      >
        {body}
      </SettingsFrame>
      <AskDialog action={action} />
    </>
  );
}
