import { type ReactNode, useContext, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { FrameState, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { type I18n, useI18n } from "../i18n/context.ts";
import { projectSettingsPath } from "../routes/route-table.ts";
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
import { NewSessionDialog, type NewSessionDraft, NewSessionDraftContext } from "./local/new-session-dialog.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { CloudFederationSection } from "./cloud-federation.tsx";
import type { Project, ProjectDetail, ProjectItemProps, Repository } from "./project-item.ts";
import { NameSection, PlaceChoice, SharedDocumentsSection } from "./project-name-place.tsx";
import { ProjectPlugins, type UseCounts } from "./project-plugins.tsx";
import { NeedPanel, PROJECT_ITEMS, type ProjectItemId, type RowFacts, rowSummaries, TRANSFER_STATES } from "./project-rows.tsx";
import { AddRepository, RepositoriesSection } from "./project-repositories.tsx";
import { SessionImageSection } from "./project-session-image.tsx";
import { type Choice, type ProjectChanges, type ProjectRows, useProjectChanges, useProjectRead, useProjectRows } from "./project-settings-state.ts";
import type { Secret } from "./secret-parts.tsx";
import { SecretList } from "./secrets.tsx";
import { type SettingsItem, SettingsFrame } from "./settings/settings-frame.tsx";
import { PaneHeading, usePaneFocus } from "./settings/settings-pane.tsx";
import { type PendingEntry, projectNameOf, ReasonField, withdrawEntry } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { LocalEnvs, LocalEnvsSummary } from "./shared/local-envs.tsx";
import type { ScreenReadView } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { SecretNames } from "./shared/secret-names.tsx";
import { ActionNotes, AskDialog, KeptNote } from "./shared/settings-parts.tsx";

// プロジェクトの設定（R28）。項目の行と、足りないものの欄（docs/nd-factory/project-settings.md の「項目の行」）。項目は 1 つだけ開き、よくする操作は行のボタンから始める。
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

// 移すかアーカイブすると失われる、このプロジェクトのシークレット
type LostSecrets = { client: RouteClient<"R28">; io: ScreenIo; frame: FrameState; returnTo: string };
const lostSecrets = (project: Project, { frame, ...read }: LostSecrets) => <SecretNames {...read} target={{ op: "secrets.list", item: { holder: "project", project_id: project.project_id }, frame }} lead="screens.projectSettings.lostSecrets" />;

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

/** 読めたプロジェクトの、項目を描くのに使うもの */
type Page = {
  t: I18n["t"];
  // URL のプロジェクト
  projectId: string;
  source: { client: RouteClient<"R28">; io: ScreenIo; returnTo: string };
  frame: FrameState;
  read: ScreenReadView<ProjectDetail>;
  project: Project;
  repositories: readonly Repository[];
  owner: boolean;
  changes: ProjectChanges;
  rows: ProjectRows;
  plugins: UseCounts | null;
  onPlugins: (counts: UseCounts | null) => void;
  secrets: readonly Secret[] | null;
  onSecrets: (secrets: readonly Secret[] | null) => void;
  onPull: (pull: RowFacts["imagePull"]) => void;
  hasLocalEnvs: boolean;
};

const propsAt = ({ source, read, project, owner, changes }: Page, item: ProjectItemId): ProjectItemProps => ({ ...source, project, owner, action: changes.actionAt(item), read });

// クラウドの連携も同じプロジェクトの版で送り、リポジトリの追加は版を上げる。名前か置き場かリポジトリを送っている間は止め、前の結果と「元に戻す」を消させる
function cloudActionOf({ projectId, changes }: Page): SettingsAction {
  const { action, actionAt, edits, repositoryEdits } = changes;
  const sending = edits.save.saving(projectId, "name") || edits.save.saving(projectId, "shared-documents") || repositoryEdits.saving;
  return { ...actionAt("cloud-federation"), busy: action.busy || sending };
}

/** 項目を開いたときの中身。null の項目は行ごと出さない */
function itemBodies(page: Page): Readonly<Record<ProjectItemId, ReactNode>> {
  const { t, projectId, source, frame, read, project, repositories, owner, changes, rows, hasLocalEnvs } = page;
  const { action, actionAt, edits, repositoryEdits, pending, withdrawalPending } = changes;
  const { open, asked, focusQuick, secretAskEnded } = rows;
  const primary = repositories.find((r) => r.primary);
  return {
    repositories: <RepositoriesSection {...propsAt(page, "repositories")} repositories={repositories} edits={repositoryEdits} open={open === "repositories"} onRemoved={() => focusQuick("repositories")} />,
    plugins: <ProjectPlugins {...source} project={project} onCount={page.onPlugins} />,
    secrets: (
      <section aria-label={t("settings.secrets.title")} data-section="secrets">
        <SecretList {...source} frame={frame} holder={{ holder: "project", project_id: project.project_id }} editable={owner} onList={page.onSecrets} ask={open === "secrets" ? asked : null} onAskEnd={secretAskEnded} />
      </section>
    ),
    "shared-documents": <SharedDocumentsSection {...propsAt(page, "shared-documents")} edits={edits} />,
    "session-image": owner && primary !== undefined ? <SessionImageSection {...source} projectId={project.project_id} repository={primary.github_repo} onPull={page.onPull} /> : null,
    "cloud-federation": project.cloud_federation === null ? null : <CloudFederationSection key={project.project_id} {...propsAt(page, "cloud-federation")} action={cloudActionOf(page)} federation={project.cloud_federation} open={open === "cloud-federation"} />,
    name: <NameSection {...propsAt(page, "name")} edits={edits} onOpen={rows.editName} onClosed={() => focusQuick("name")} />,
    assignment: (
      <AssignmentSection
        read={{ ...source, frame }}
        project={project}
        frame={frame}
        owner={owner}
        action={actionAt("assignment")}
        pending={pending}
        withdrawalPending={withdrawalPending}
        onWithdrawPending={(entry) => withdrawPending(source.io, entry, actionAt("assignment"), read.reload)}
      />
    ),
    "local-env": hasLocalEnvs ? <LocalEnvs {...source} target={{ projectId }} empty={<p className="nd-note">{t("local.env.askInTalk")}</p>} /> : null,
    danger: owner && pending === null ? <DangerSection read={{ ...source, frame }} project={project} action={actionAt("danger")} locked={action.busy || action.left !== null} /> : null,
  };
}

/** 行の右に置くボタン。オーナーにだけ出す */
function itemQuicks({ t, source, project, rows, secrets }: Page): Readonly<Partial<Record<ProjectItemId, ReactNode>>> {
  const { choice, toggleChoice } = rows;
  const unplaced = project.shared_document_repository === null;
  return {
    repositories: (
      <Button aria-label={t("screens.projectSettings.actions.addOf")} aria-expanded={choice === "repositories"} onClick={() => toggleChoice("repositories")}>
        {t("screens.projectSettings.actions.add")}
      </Button>
    ),
    secrets: (
      <Button aria-label={t("screens.secrets.add")} needsConnection={!source.io.online()} disabled={secrets === null} onClick={() => rows.askSecret(null)}>
        {t("screens.secrets.create")}
      </Button>
    ),
    "shared-documents": (
      <Button aria-label={t(unplaced ? "screens.sharedDocuments.openOf" : "screens.sharedDocuments.changeOf")} aria-expanded={choice === "shared-documents"} onClick={() => toggleChoice("shared-documents")}>
        {t(unplaced ? "screens.sharedDocuments.open" : "screens.sharedDocuments.change")}
      </Button>
    ),
    name: (
      <Button aria-label={t("screens.projectSettings.actions.editName")} onClick={() => rows.editName(project.name)}>
        {t("screens.projectSettings.actions.edit")}
      </Button>
    ),
  };
}

/** 行のボタンが、行のすぐ下に出す欄 */
function choiceForm(page: Page, choice: Choice): ReactNode {
  const { project, repositories, changes, rows } = page;
  const shared = { ...propsAt(page, choice), onSaved: () => rows.choiceSaved(choice) };
  return choice === "repositories" ? (
    <AddRepository key={project.team_id} {...shared} registered={repositories} edits={changes.repositoryEdits} />
  ) : (
    <PlaceChoice {...shared} edits={changes.edits} repositories={repositories} />
  );
}

/** 行のすぐ下に出す、欄と変えた結果。無ければ null */
function belowOf(page: Page, item: ProjectItemId): ReactNode {
  const { action, changed, edits, repositoryEdits } = page.changes;
  const { choice } = page.rows;
  const chosen = page.owner && choice === item ? choiceForm(page, choice) : null;
  const noted = changed === item && (action.note !== null || action.left !== null);
  // 共有文書の置き場だからと断られた理由は、リポジトリを追加する欄が対象と次の操作を添えて出す
  const saved = item !== "repositories" ? edits.resultAt(item) : chosen !== null && repositoryEdits.refused !== null ? null : repositoryEdits.result;
  return chosen === null && !noted && saved === null ? null : (
    <>
      {chosen}
      {noted ? <ActionNotes action={action} online={page.source.io.online()} /> : null}
      {saved}
    </>
  );
}

/** 項目の行と、行より上の知らせ */
function projectItems(page: Page, imagePull: RowFacts["imagePull"], created: boolean): { items: readonly SettingsItem[]; notice: ReactNode } {
  const { t, projectId, source, frame, project, repositories, owner, changes, rows, plugins, secrets, hasLocalEnvs } = page;
  const summaries = rowSummaries(t, {
    project,
    repositories,
    teamName: teamNameOf(frame, project.team_id),
    plugins,
    secrets,
    imagePull,
    pending: changes.pending !== null || changes.withdrawalPending !== null,
    localEnvs: hasLocalEnvs ? <LocalEnvsSummary {...source} target={{ projectId }} /> : null,
  });
  const bodies = itemBodies(page);
  const quicks = itemQuicks(page);
  const shown = (Object.keys(PROJECT_ITEMS) as ProjectItemId[]).filter((item) => bodies[item] !== null);
  const items = shown.map((item) => ({ id: item, title: PROJECT_ITEMS[item], ...summaries[item], body: bodies[item], quick: owner ? quicks[item] : undefined, below: belowOf(page, item) }));
  const notice = (
    <div data-state="rows">
      {created ? (
        <p className="nd-note" role="status" data-created="">
          {t("screens.projectSettings.states.created")}
        </p>
      ) : null}
      {owner ? (
        <NeedPanel shown={shown} summaries={summaries} secrets={secrets} onOpen={(item) => (item === "secrets" ? rows.askSecret(null) : rows.openItem(item))} onPutValue={rows.askSecret} />
      ) : (
        <p className="nd-note" role="note" data-part="owner-only">
          {t("settings.team.ownerOnly")}
        </p>
      )}
    </div>
  );
  return { items, notice };
}

/** 項目の行を出せないときに、代わりに出すもの */
function unreadBody(read: ScreenReadView<ProjectDetail>): ReactNode {
  switch (read.kind) {
    case "loading":
      return <Loading />;
    case "error":
      return <ErrorNotice code="unavailable" onRetry={read.reload} />;
    case "notFound":
    case "empty":
    case "held":
      return <EmptyState kind="notFound" nextTo="/" />;
    case "rows":
    case "offline":
      return <EmptyState kind="offlineNotCached" nextTo="/" />;
  }
}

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

  const read = useProjectRead(client, io, { projectId, returnTo });
  const action = useSettingsAction(client, io, { returnTo, routeProjectId: projectId, failed: "screens.projectSettings.states.failed", reload: read.reload });
  const changes = useProjectChanges(client, io, { projectId, returnTo, read, action });
  const rows = useProjectRows(heading, changes);
  // 項目の中で読むものを、行の印と今の値と、足りないものの欄に使う
  const [plugins, setPlugins] = useState<UseCounts | null>(null);
  const [secrets, setSecrets] = useState<readonly Secret[] | null>(null);
  const [imagePull, setImagePull] = useState<RowFacts["imagePull"]>(null);
  const hasLocalEnvs = useContext(FeatureFlagsContext).get("local_environment") === true;

  const { project } = changes.edits;
  const owner = frame.role(project) === "owner";
  const page: Page | null =
    read.kind !== "rows" || project === null
      ? null
      : { t, projectId, source: { client, io, returnTo }, frame, read, project, repositories: read.value.repositories, owner, changes, rows, plugins, onPlugins: setPlugins, secrets, onSecrets: setSecrets, onPull: setImagePull, hasLocalEnvs };
  const shown = page === null ? null : projectItems(page, imagePull, created);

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
            {shown?.notice}
          </>
        }
        items={shown?.items ?? []}
      >
        {shown === null ? unreadBody(read) : null}
      </SettingsFrame>
      <AskDialog action={action} />
    </>
  );
}
