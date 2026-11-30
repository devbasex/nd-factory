import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { useCallback, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import type { FrameState, ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { PendingBadge } from "../ui/pending-badge.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { type PendingEntry, projectNameOf, ReasonField, usePendingEntry } from "./shared/decision.tsx";
import { checkFields, type FieldErrors } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";

// R8 プロジェクトの設定。名前・リポジトリ（主・サブ）・割り当てたチーム・移す先と状態（screens.md の「設定の各画面」の R8 の行）。
// オフラインでは「読めない」画面で、つながっていない端末で開いても中身を出さない。割り当てを移す・取り下げる・閉じるは
// 確定待ちの操作で、表示したまま接続が切れたときだけ確定待ちに置ける（screens.md の「操作の 3 つの区分」）。
// メンバーには操作を出さず、読む項目だけを出す（決定 120）

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "projects.get" }>;
type Project = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type Transfer = NonNullable<Project["transfer"]>;
type Repository = ListRow<"repositories.list">;
type Installation = ListRow<"github_installations.list">;
type Detail = { project: Project | null; repositories: Repository[] };

const TRANSFER_STATES: Record<Transfer["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  stopping: { tone: "running", key: "screens.projectSettings.transferStates.stopping" },
  waiting: { tone: "waiting", key: "screens.projectSettings.transferStates.waiting" },
  withdrawn: { tone: "neutral", key: "screens.projectSettings.transferStates.withdrawn" },
};

const teamNameOf = (frame: FrameState, teamId: string): string => frame.teams?.find((t) => t.team_id === teamId)?.name ?? teamId;

// 確定待ちの件の取り下げ。端末から消せた件のほかは、サーバーに届いたかが分からない
function withdrawPending(io: ScreenIo, pending: PendingEntry | null, action: SettingsAction, reload: () => void): void {
  const device = io.device;
  if (pending === null || device === null) return;
  action.setNote(null);
  const unknown = () => {
    action.setNote({ key: "screens.decision.states.resultUnknown", alert: false });
    reload();
  };
  void device.withdraw(pending.answerTag).then((result) => (result === "removed" ? undefined : unknown()), unknown);
}

function NameSection({ project, owner, action, online }: { project: Project; owner: boolean; action: SettingsAction; online: boolean }) {
  const { t } = useI18n();
  const [name, setName] = useState(project.name);
  const [errors, setErrors] = useState<FieldErrors>({});
  const submit = () => {
    const checked = checkFields("projects.update", { name });
    if (!checked.ok) {
      setErrors("errors" in checked ? checked.errors : {});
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
          <TextField label={t("fields.projects_update.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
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
  client: RouteClient<"R8">;
  io: ScreenIo;
  returnTo: string;
};

// リポジトリの一覧と、持ち主にだけ出す足す・外す。主は外せない
function RepositoriesSection({ project, repositories, owner, action, client, io, returnTo }: RepositoriesProps) {
  const { t } = useI18n();
  const online = io.online();
  const sorted = [...repositories].sort((a, b) => Number(b.primary) - Number(a.primary));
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
            {owner && !r.primary ? (
              <Button needsConnection={!online} disabled={action.busy} onClick={() => remove(r)}>
                {t("screens.projectSettings.actions.remove")}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {owner ? (
        <AddRepository key={project.team_id} project={project} registered={repositories} action={action} client={client} io={io} returnTo={returnTo} />
      ) : null}
    </section>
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
  const spec = useMemo(
    (): ReadSpec<"R8", Installation[]> => ({
      reads: [{ op: "github_installations.list", item: { team_id: project.team_id }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["github_installations.list"] ?? []) as Installation[],
    }),
    [project.team_id, returnTo],
  );
  const installations = useScreenRead(spec, client, io);
  const [repo, setRepo] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const known = new Set(registered.map((r) => r.github_repo));
  const candidates =
    installations.kind === "rows" || installations.kind === "empty"
      ? [...new Set(installations.value.filter((i) => i.state === "active").flatMap((i) => i.repositories))].filter((r) => !known.has(r))
      : null;

  const add = () => {
    const values = { github_repo: repo };
    const checked = checkFields("repositories.add", repo === "" ? {} : values);
    if (!checked.ok) {
      setErrors("errors" in checked ? checked.errors : {});
      return;
    }
    setErrors({});
    action.run("repositories.add", values, { ids: { project_id: project.project_id } }, "screens.projectSettings.states.added", () => setRepo(""));
  };

  if (installations.kind === "loading") return null;
  if (candidates === null) return <p className="nd-note">{t("screens.projectSettings.items.unread")}</p>;
  if (candidates.length === 0) return <p className="nd-note">{t("screens.projectSettings.empty.candidates")}</p>;
  return (
    <div data-part="add">
      <SelectField
        label={t("fields.repositories_add.github_repo.label")}
        value={repo}
        options={[{ value: "", label: "—" }, ...candidates.map((c) => ({ value: c, label: c }))]}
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

type AssignmentProps = {
  project: Project;
  frame: FrameState;
  owner: boolean;
  action: SettingsAction;
  // プロジェクトを対象にした確定待ち（割り当てを移す・閉じる）と、移行を対象にした確定待ち（取り下げる）
  pending: PendingEntry | null;
  withdrawalPending: PendingEntry | null;
  onWithdrawPending: (entry: PendingEntry | null) => void;
};

// 割り当てたチームと、移す先と状態。移す・取り下げるは確定待ちの操作で、つながっていなければ確定待ちに置く
function AssignmentSection({ project, frame, owner, action, pending, withdrawalPending, onWithdrawPending }: AssignmentProps) {
  const { t } = useI18n();
  const [to, setTo] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [confirming, setConfirming] = useState<"transfer" | "withdraw" | null>(null);
  const [reason, setReason] = useState("");
  const transfer = project.transfer;
  const destinations = (frame.teams ?? []).filter((team) => team.team_id !== project.team_id);
  const locked = action.busy || action.left !== null;

  const ask = () => {
    // 選んでいない欄は値を渡さず、必須の欄の空として文言を出す
    const checked = checkFields("project_transfers.create", to === "" ? {} : { to_team_id: to });
    if (!checked.ok) {
      setErrors("errors" in checked ? checked.errors : {});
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
    const checked = checkFields("project_transfers.delete", values);
    if (!checked.ok) {
      setErrors("errors" in checked ? checked.errors : {});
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
        body={t("screens.projectSettings.transfer.body", { count: project.unfinished_sprints })}
        confirmLabel={t("screens.projectSettings.actions.transfer")}
        onConfirm={confirm}
        onClose={() => setConfirming(null)}
      />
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

// 閉じる。確定待ちの操作で、確定すると見えなくなるのでオーガナイザーの一覧へ移る
function CloseSection({ project, action, locked }: { project: Project; action: SettingsAction; locked: boolean }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const confirm = () => {
    const values = reason === "" ? {} : { reason };
    const checked = checkFields("projects.close", values);
    if (!checked.ok) {
      setErrors("errors" in checked ? checked.errors : {});
      return;
    }
    setErrors({});
    setOpen(false);
    action.run("projects.close", values, { ids: { project_id: project.project_id }, check: { version: project.version } }, "result.confirmed", () =>
      navigate("/", { replace: true }),
    );
  };
  return (
    <section aria-label={t("screens.projectSettings.sections.close")} data-section="close">
      <h2>{t("screens.projectSettings.sections.close")}</h2>
      <p>
        <Button disabled={locked} onClick={() => setOpen(true)}>
          {t("screens.projectSettings.actions.close")}
        </Button>
      </p>
      <ConfirmDialog
        open={open}
        title={t("screens.projectSettings.close.title")}
        body={t("screens.projectSettings.close.body", { count: project.unfinished_sprints })}
        confirmLabel={t("screens.projectSettings.actions.close")}
        onConfirm={confirm}
        onClose={() => setOpen(false)}
      >
        <ReasonField id="nd-project-close-reason" label={t("fields.projects_close.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
      </ConfirmDialog>
    </section>
  );
}

export function ProjectSettingsScreen({ client, io, frame, params }: RouteScreenProps<"R8">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  const projectId = params["projectId"] ?? "";
  // プロジェクトを作る（R10）から確定して移ったときは「作りました」を出す
  const created = (location.state as { created?: unknown } | null)?.created === true;

  const spec = useMemo(
    (): ReadSpec<"R8", Detail> => ({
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
  const onRejected = useCallback((reason: string) => action.setNote({ key: reasonKey(reason), alert: true }), [action.setNote]);
  const detail = read.kind === "rows" ? read.value : null;
  const project = detail?.project ?? null;
  const pending = usePendingEntry(io.device, projectId, reload, onRejected);
  const withdrawalPending = usePendingEntry(io.device, project?.transfer?.transfer_id ?? "", reload, onRejected);
  const owner = frame.role(project) === "owner";
  const online = io.online();

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={reload} />;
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
        {action.note === null ? null : (
          <p className="nd-note" role={action.note.alert ? "alert" : "status"} data-part="note">
            {t(action.note.key)}
          </p>
        )}
        {action.left === null ? null : (
          <p>
            <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={action.recheck}>
              {t("write.resume.recheck")}
            </Button>
          </p>
        )}
        <NameSection key={`${project.project_id}:${project.version}`} project={project} owner={owner} action={action} online={online} />
        <RepositoriesSection project={project} repositories={detail.repositories} owner={owner} action={action} client={client} io={io} returnTo={returnTo} />
        <AssignmentSection
          project={project}
          frame={frame}
          owner={owner}
          action={action}
          pending={pending}
          withdrawalPending={withdrawalPending}
          onWithdrawPending={(entry) => withdrawPending(io, entry, action, reload)}
        />
        {owner && pending === null ? <CloseSection project={project} action={action} locked={action.busy || action.left !== null} /> : null}
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.projectSettings.title")} description={project?.name ?? projectNameOf(frame, projectId)} />
      {body}
      <ConfirmDialog
        open={action.blind}
        title={t("write.blind.title")}
        body={t("write.blind.body")}
        confirmLabel={t("write.blind.action")}
        onConfirm={action.sendBlind}
        onClose={action.dropBlind}
      />
    </>
  );
}
