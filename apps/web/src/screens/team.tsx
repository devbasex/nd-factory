import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { generatePath, Link, useLocation, useNavigate, useSearchParams } from "react-router";
import type { FrameState, ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { PendingBadge } from "../ui/pending-badge.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { ReasonField, usePendingEntry } from "./shared/decision.tsx";
import { checkFields, type FieldErrors } from "./shared/form.ts";
import { type ReadSpec, type ScreenReadView, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";

// R9 チーム。チームの名前・席の一覧・招待の一覧・プロジェクトの一覧・受け入れ待ちの割り当て（screens.md の「設定の各画面」の R9 の行）。
// オフラインでは「読めない」画面で、つながっていない端末で開いても中身を出さない。割り当てを受け入れるは確定待ちの操作で、
// 表示したまま接続が切れたときだけ確定待ちに置ける（screens.md の「オフライン」）。メンバーには操作を出さず読むだけ（決定 120）。
// 招待のリンク（クエリパラメータ invitation）から開いたときは、チームの中身を読まず、招待を受ける操作だけを出す（#28 の詳細設計の「R9 の招待のリンク」）

type Team = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "teams.get" }>>, { ok: true }>["item"];
type Seat = ListRow<"seats.list">;
type Invitation = ListRow<"invitations.list">;
type Project = ListRow<"projects.list">;
type Transfer = ListRow<"project_transfers.list">;
type Detail = { team: Team | null; seats: Seat[] };
type SeatRole = Seat["role"];

const ROLE_KEYS: Record<SeatRole, MessageKey> = { owner: "screens.team.roles.owner", member: "screens.team.roles.member" };

const INVITATION_STATES: Record<Invitation["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  pending: { tone: "waiting", key: "screens.team.invitationStates.pending" },
  accepted: { tone: "done", key: "screens.team.invitationStates.accepted" },
  withdrawn: { tone: "neutral", key: "screens.team.invitationStates.withdrawn" },
  expired: { tone: "stopped", key: "screens.team.invitationStates.expired" },
};

const TRANSFER_STATES: Record<Transfer["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  stopping: { tone: "running", key: "screens.team.transferStates.stopping" },
  waiting: { tone: "waiting", key: "screens.team.transferStates.waiting" },
};

const teamPath = (teamId: string) => generatePath(routePath("R9"), { teamId });

// 選んでいない欄と空の欄は値を渡さず、必須の欄の空として文言を出す
const filled = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ""));

function errorsOf(operation: string, values: Record<string, string>): { values: Record<string, string>; errors: FieldErrors | null } {
  const sent = filled(values);
  const checked = checkFields(operation, sent);
  return { values: sent, errors: checked.ok ? null : "errors" in checked ? checked.errors : {} };
}

// 主の読み出し（チームと席）と別に並べて読む一覧の、出せる行。読み込み中は loading、読めなければ unread
function rowsOf<T>(read: ScreenReadView<T[]>): T[] | "loading" | "unread" {
  if (read.kind === "rows" || read.kind === "empty") return read.value;
  return read.kind === "loading" ? "loading" : "unread";
}

function ListState({ rows, emptyKey, children }: { rows: unknown[] | "loading" | "unread"; emptyKey: MessageKey; children: ReactNode }) {
  const { t } = useI18n();
  if (rows === "loading") return <Loading />;
  if (rows === "unread") return <p className="nd-note">{t("screens.team.items.unread")}</p>;
  if (rows.length === 0) return <p className="nd-note">{t(emptyKey)}</p>;
  return <ul className="nd-queue">{children}</ul>;
}

function ActionNotes({ action, online }: { action: SettingsAction; online: boolean }) {
  const { t } = useI18n();
  return (
    <>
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
    </>
  );
}

function BlindDialog({ action }: { action: SettingsAction }) {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      open={action.blind}
      title={t("write.blind.title")}
      body={t("write.blind.body")}
      confirmLabel={t("write.blind.action")}
      onConfirm={action.sendBlind}
      onClose={action.dropBlind}
    />
  );
}

// ---- 招待のリンク ----

type InvitationProps = { client: RouteClient<"R9">; io: ScreenIo; frame: FrameState; frameClient: RouteClient<"frame"> | undefined; teamId: string; invitationId: string };

// 招待を受ける操作だけを出す。招かれた人はまだ席を持たないので、役割を見ず、チームの中身と管理の操作を読まず出さない。
// 受けて加わったら、枠の一覧を読み直し、invitation を外した R9 を開く（そこからは一般のレイアウトと役割の判定に乗る）
function InvitationAccept({ client, io, frame, frameClient, teamId, invitationId }: InvitationProps) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const action = useSettingsAction(client, io, {
    returnTo: `${location.pathname}${location.search}`,
    failed: "screens.team.states.failed",
    reload: () => {},
    ...(frameClient === undefined ? {} : { frame: frameClient }),
    // 期限切れ・取り下げ・別の利用者宛ての招待は、アイテムの 404・409
    rejectedKey: (status, reason) => (status === 404 || status === 409 ? "screens.team.invitation.unusable" : reasonKey(reason)),
    changedIsDone: true,
  });
  const online = io.online();
  const accept = () =>
    action.run("invitations.accept", {}, { ids: { invitation_id: invitationId, team_id: teamId } }, "screens.team.states.joined", () => {
      frame.reloadPlaces?.();
      void navigate(teamPath(teamId), { replace: true });
    });
  return (
    <>
      <TopBar title={t("screens.team.invitation.title")} />
      <div data-state="invitation">
        <p>{t("screens.team.invitation.body")}</p>
        <ActionNotes action={action} online={online} />
        <p>
          <Button variant="primary" needsConnection={!online} disabled={action.busy || action.left !== null} onClick={accept}>
            {t("screens.team.actions.acceptInvitation")}
          </Button>
        </p>
      </div>
      <BlindDialog action={action} />
    </>
  );
}

// ---- チームの中身 ----

function NameSection({ team, owner, action, online }: { team: Team; owner: boolean; action: SettingsAction; online: boolean }) {
  const { t } = useI18n();
  const [name, setName] = useState(team.name);
  const [errors, setErrors] = useState<FieldErrors>({});
  const submit = () => {
    const checked = errorsOf("teams.update", { name });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    action.run("teams.update", checked.values, { ids: { team_id: team.team_id }, check: { version: team.version } }, "screens.team.states.renamed");
  };
  return (
    <section aria-label={t("screens.team.sections.name")} data-section="name">
      <h2>{t("screens.team.sections.name")}</h2>
      {owner ? (
        <>
          <TextField label={t("fields.teams_update.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
          <p>
            <Button needsConnection={!online} disabled={action.busy} onClick={submit}>
              {t("screens.team.actions.rename")}
            </Button>
          </p>
        </>
      ) : (
        <p data-part="name">{team.name}</p>
      )}
    </section>
  );
}

// 席の一覧。メンバーにも全員の席を出す。持ち主にだけ、役割を変える・外す（確認）を出す。
// 自分の席を変えた・外したときは、枠の役割と場所の一覧（teams.list）も読み直す。読み直さないと古い役割のまま持ち主の操作が残る
type SeatsProps = { team: Team; seats: readonly Seat[]; owner: boolean; action: SettingsAction; online: boolean; frame: FrameState; self: string | null };
function SeatsSection({ team, seats, owner, action, online, frame, self }: SeatsProps) {
  const { t } = useI18n();
  const [removing, setRemoving] = useState<Seat | null>(null);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const ids = (seat: Seat) => ({ team_id: team.team_id, user_id: seat.user_id });
  const afterOwn = (seat: Seat) => (self !== null && seat.user_id === self ? () => frame.reloadPlaces?.() : undefined);
  const changeRole = (seat: Seat) => {
    const role: SeatRole = seat.role === "owner" ? "member" : "owner";
    action.run("seats.update", { role }, { ids: ids(seat), check: { version: seat.version } }, "screens.team.states.roleChanged", afterOwn(seat));
  };
  const remove = () => {
    if (removing === null) return;
    const checked = errorsOf("seats.delete", { reason });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    setRemoving(null);
    setReason("");
    action.run("seats.delete", checked.values, { ids: ids(removing), check: { version: removing.version } }, "screens.team.states.removed", afterOwn(removing));
  };
  return (
    <section aria-label={t("screens.team.sections.seats")} data-section="seats">
      <h2>{t("screens.team.sections.seats")}</h2>
      <ul className="nd-queue">
        {seats.map((s) => (
          <li key={s.user_id} className="nd-queue-row" data-seat={s.user_id}>
            <span>{s.display_name === "" ? t("screens.team.items.noName") : s.display_name}</span>
            <span className="nd-note">{t(ROLE_KEYS[s.role])}</span>
            <span className="nd-note">
              {t("screens.team.items.addedAt")} <TimeText iso={s.added_at} mode="absolute" />
            </span>
            {owner ? (
              <>
                <Button needsConnection={!online} disabled={action.busy} onClick={() => changeRole(s)}>
                  {t(s.role === "owner" ? "screens.team.actions.toMember" : "screens.team.actions.toOwner")}
                </Button>
                <Button needsConnection={!online} disabled={action.busy} onClick={() => setRemoving(s)}>
                  {t("screens.team.actions.remove")}
                </Button>
              </>
            ) : null}
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={removing !== null}
        title={t("screens.team.remove.title")}
        body={t("screens.team.remove.body", { name: removing === null || removing.display_name === "" ? t("screens.team.items.noName") : removing.display_name })}
        confirmLabel={t("screens.team.actions.remove")}
        onConfirm={remove}
        onClose={() => setRemoving(null)}
      >
        <ReasonField id="nd-seat-remove-reason" label={t("fields.seats_delete.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
      </ConfirmDialog>
    </section>
  );
}

type InvitationsProps = { team: Team; invitations: Invitation[] | "loading" | "unread"; owner: boolean; action: SettingsAction; online: boolean };

// 招待の一覧。持ち主にだけ、人を招く（ダイアログ）と、待っている招待の取り下げ（確認）を出す
function InvitationsSection({ team, invitations, owner, action, online }: InvitationsProps) {
  const { t } = useI18n();
  const [inviting, setInviting] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<SeatRole>("member");
  const [withdrawing, setWithdrawing] = useState<Invitation | null>(null);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});

  const invite = () => {
    const checked = errorsOf("invitations.create", { email, role });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    setInviting(false);
    action.run("invitations.create", checked.values, { ids: { team_id: team.team_id } }, "screens.team.states.invited", () => setEmail(""));
  };
  const withdraw = () => {
    if (withdrawing === null) return;
    const checked = errorsOf("invitations.delete", { reason });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    const target = withdrawing;
    setWithdrawing(null);
    setReason("");
    action.run("invitations.delete", checked.values, { ids: { team_id: team.team_id, invitation_id: target.invitation_id } }, "screens.team.states.withdrawn");
  };

  return (
    <section aria-label={t("screens.team.sections.invitations")} data-section="invitations">
      <h2>{t("screens.team.sections.invitations")}</h2>
      <ListState rows={invitations} emptyKey="screens.team.empty.invitations">
        {Array.isArray(invitations) &&
          invitations.map((i) => {
            const state = INVITATION_STATES[i.state];
            return (
              <li key={i.invitation_id} className="nd-queue-row" data-invitation={i.invitation_id}>
                <span>{i.email}</span>
                <span className="nd-note">{t(ROLE_KEYS[i.role])}</span>
                <StatusBadge tone={state.tone} labelKey={state.key} />
                <span className="nd-note">
                  {t("screens.team.items.expires")} <TimeText iso={i.expires_at} mode="absolute" />
                </span>
                {owner && i.state === "pending" ? (
                  <Button needsConnection={!online} disabled={action.busy} onClick={() => setWithdrawing(i)}>
                    {t("screens.team.actions.withdraw")}
                  </Button>
                ) : null}
              </li>
            );
          })}
      </ListState>
      {owner ? (
        <p>
          <Button needsConnection={!online} disabled={action.busy} onClick={() => setInviting(true)}>
            {t("screens.team.actions.invite")}
          </Button>
        </p>
      ) : null}
      <ConfirmDialog
        open={inviting}
        title={t("screens.team.invite.title")}
        body={t("screens.team.invite.body")}
        confirmLabel={t("screens.team.actions.inviteSend")}
        onConfirm={invite}
        onClose={() => setInviting(false)}
      >
        <TextField label={t("fields.invitations_create.email.label")} value={email} onChange={setEmail} errorKey={errors["email"]} />
        <SelectField
          label={t("fields.invitations_create.role.label")}
          value={role}
          options={(["member", "owner"] as const).map((r) => ({ value: r, label: t(ROLE_KEYS[r]) }))}
          onChange={(value) => setRole(value === "owner" ? "owner" : "member")}
        />
      </ConfirmDialog>
      <ConfirmDialog
        open={withdrawing !== null}
        title={t("screens.team.withdraw.title")}
        body={t("screens.team.withdraw.body", { email: withdrawing?.email ?? "" })}
        confirmLabel={t("screens.team.actions.withdraw")}
        onConfirm={withdraw}
        onClose={() => setWithdrawing(null)}
      >
        <ReasonField
          id="nd-invitation-withdraw-reason"
          label={t("fields.invitations_delete.reason.label")}
          value={reason}
          onChange={setReason}
          errorKey={errors["reason"]}
        />
      </ConfirmDialog>
    </section>
  );
}

// このチームに割り当てたプロジェクト。持ち主にだけ、プロジェクトを作る（R10 へ）を出す
function ProjectsSection({ teamId, projects, owner }: { teamId: string; projects: Project[] | "loading" | "unread"; owner: boolean }) {
  const { t } = useI18n();
  return (
    <section aria-label={t("screens.team.sections.projects")} data-section="projects">
      <h2>{t("screens.team.sections.projects")}</h2>
      <ListState rows={projects} emptyKey="screens.team.empty.projects">
        {Array.isArray(projects) &&
          projects.map((p) => (
            <li key={p.project_id} data-project={p.project_id}>
              <Link className="nd-queue-row" to={generatePath(routePath("R3"), { projectId: p.project_id })}>
                {p.name}
              </Link>
            </li>
          ))}
      </ListState>
      {owner ? (
        <Link className="nd-link-block" to={generatePath(routePath("R10"), { teamId })}>
          {t("screens.team.actions.createProject")}
        </Link>
      ) : null}
    </section>
  );
}

type TransferRowProps = { teamId: string; transfer: Transfer; owner: boolean; io: ScreenIo; action: SettingsAction; reload: () => void };

// 受け入れ待ちの割り当ての 1 行。受け入れるは確定待ちの操作で、止め終えた（waiting）移行だけに出す。
// 確定待ちに置くとき、対象のバージョン・移行の ID・受け入れ先のチームの ID を照合の値にする
function TransferRow({ teamId, transfer, owner, io, action, reload }: TransferRowProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const onRejected = useCallback((reason: string) => action.setNote({ key: reasonKey(reason), alert: true }), [action.setNote]);
  const pending = usePendingEntry(io.device, transfer.transfer_id, reload, onRejected);
  const state = TRANSFER_STATES[transfer.state];
  const accept = () => {
    setOpen(false);
    action.run(
      "project_transfers.accept",
      {},
      {
        ids: { transfer_id: transfer.transfer_id, team_id: teamId },
        check: { version: transfer.version },
        transfer: { teamId, transferId: transfer.transfer_id },
      },
      "screens.team.states.accepted",
    );
  };
  const withdrawPending = () => {
    const device = io.device;
    if (pending === null || device === null) return;
    const unknown = () => {
      action.setNote({ key: "screens.decision.states.resultUnknown", alert: false });
      reload();
    };
    void device.withdraw(pending.answerTag).then((result) => (result === "removed" ? undefined : unknown()), unknown);
  };
  return (
    <li className="nd-queue-row" data-transfer={transfer.transfer_id}>
      <span>{transfer.project_name}</span>
      <span className="nd-note">{t("screens.team.items.from", { team: transfer.from_team_name })}</span>
      <StatusBadge tone={state.tone} labelKey={state.key} />
      {!owner || transfer.state !== "waiting" ? null : pending !== null ? (
        <PendingBadge deadline={pending.deadline} onWithdraw={withdrawPending} />
      ) : (
        <Button disabled={action.busy || action.left !== null} onClick={() => setOpen(true)}>
          {t("screens.team.actions.accept")}
        </Button>
      )}
      <ConfirmDialog
        open={open}
        title={t("screens.team.accept.title")}
        body={t("screens.team.accept.body", { project: transfer.project_name, team: transfer.from_team_name })}
        confirmLabel={t("screens.team.actions.accept")}
        onConfirm={accept}
        onClose={() => setOpen(false)}
      />
    </li>
  );
}

// チームを作るダイアログ。作った人は持ち主になる。作ったら枠の一覧を読み直し、作ったチームの R9 へ移る
function CreateTeam({ frame, action, online }: { frame: FrameState; action: SettingsAction; online: boolean }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const create = () => {
    const checked = errorsOf("teams.create", { name });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    setOpen(false);
    action.run("teams.create", checked.values, { ids: {} }, "screens.team.states.created", (item) => {
      setName("");
      frame.reloadPlaces?.();
      if (typeof item["team_id"] === "string") void navigate(teamPath(item["team_id"]));
    });
  };
  return (
    <section aria-label={t("screens.team.sections.create")} data-section="create">
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={() => setOpen(true)}>
          {t("screens.team.actions.createTeam")}
        </Button>
      </p>
      <ConfirmDialog
        open={open}
        title={t("screens.team.create.title")}
        body={t("screens.team.create.body")}
        confirmLabel={t("screens.team.actions.create")}
        onConfirm={create}
        onClose={() => setOpen(false)}
      >
        <TextField label={t("fields.teams_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
      </ConfirmDialog>
    </section>
  );
}

type TeamBodyProps = { client: RouteClient<"R9">; io: ScreenIo; frame: FrameState; self: string | null; teamId: string };
function TeamBody({ client, io, frame, self, teamId }: TeamBodyProps) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  // 主の読み出しはチームと席。招待・プロジェクト・受け入れ待ちは別の組にして並べて読む（1 つの組の読み出しは順に送るため）
  const spec = useMemo(
    (): ReadSpec<"R9", Detail> => ({
      reads: [
        { op: "teams.get", item: { team_id: teamId } },
        { op: "seats.list", item: { team_id: teamId }, pages: "all" },
      ],
      offline: "unreadable",
      returnTo,
      select: (parts) => ({ team: (parts["teams.get"] ?? null) as Team | null, seats: (parts["seats.list"] ?? []) as Seat[] }),
    }),
    [teamId, returnTo],
  );
  const invitationsSpec = useMemo(
    (): ReadSpec<"R9", Invitation[]> => ({
      reads: [{ op: "invitations.list", item: { team_id: teamId }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["invitations.list"] ?? []) as Invitation[],
    }),
    [teamId, returnTo],
  );
  const projectsSpec = useMemo(
    (): ReadSpec<"R9", Project[]> => ({
      reads: [{ op: "projects.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo,
      // 見られるプロジェクトのうち、このチームに割り当てたものだけを出す
      select: (parts) => ((parts["projects.list"] ?? []) as Project[]).filter((p) => p.team_id === teamId),
    }),
    [teamId, returnTo],
  );
  const transfersSpec = useMemo(
    (): ReadSpec<"R9", Transfer[]> => ({
      reads: [{ op: "project_transfers.list", item: { team_id: teamId }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      // ダミーは行を絞らないので、このチームへ移す移行だけを出す
      select: (parts) => ((parts["project_transfers.list"] ?? []) as Transfer[]).filter((r) => r.to_team_id === teamId),
    }),
    [teamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const invitationsRead = useScreenRead(invitationsSpec, client, io);
  const projectsRead = useScreenRead(projectsSpec, client, io);
  const transfersRead = useScreenRead(transfersSpec, client, io);
  const reloadMain = read.reload;
  const reloadInvitations = invitationsRead.reload;
  const reloadProjects = projectsRead.reload;
  const reloadTransfers = transfersRead.reload;
  // 書き込みの確定の後と拒まれた後は、どの組も読み直す
  const reload = useCallback(() => {
    reloadMain();
    reloadInvitations();
    reloadProjects();
    reloadTransfers();
  }, [reloadMain, reloadInvitations, reloadProjects, reloadTransfers]);
  const transfers = rowsOf(transfersRead);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.team.states.failed", reload });
  const owner = frame.role(null) === "owner";
  const online = io.online();
  const detail = read.kind === "rows" ? read.value : null;
  const team = detail?.team ?? null;

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={reload} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (detail === null || team === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    body = (
      <div data-state="rows">
        <ActionNotes action={action} online={online} />
        <NameSection key={`${team.team_id}:${team.version}`} team={team} owner={owner} action={action} online={online} />
        <SeatsSection team={team} seats={detail.seats} owner={owner} action={action} online={online} frame={frame} self={self} />
        <InvitationsSection team={team} invitations={rowsOf(invitationsRead)} owner={owner} action={action} online={online} />
        <ProjectsSection teamId={teamId} projects={rowsOf(projectsRead)} owner={owner} />
        <section aria-label={t("screens.team.sections.transfers")} data-section="transfers">
          <h2>{t("screens.team.sections.transfers")}</h2>
          <ListState rows={transfers} emptyKey="screens.team.empty.transfers">
            {Array.isArray(transfers) &&
              transfers.map((r) => <TransferRow key={r.transfer_id} teamId={teamId} transfer={r} owner={owner} io={io} action={action} reload={reload} />)}
          </ListState>
        </section>
        <CreateTeam frame={frame} action={action} online={online} />
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.team.title")} description={team?.name ?? frame.teams?.find((x) => x.team_id === teamId)?.name} />
      {body}
      <BlindDialog action={action} />
    </>
  );
}

export function TeamScreen({ client, io, frame, self, params, frameClient }: RouteScreenProps<"R9"> & { frameClient?: RouteClient<"frame"> }) {
  const [search] = useSearchParams();
  const teamId = params["teamId"] ?? "";
  const invitation = search.get("invitation");
  if (invitation !== null) {
    return <InvitationAccept key={invitation} client={client} io={io} frame={frame} frameClient={frameClient} teamId={teamId} invitationId={invitation} />;
  }
  return <TeamBody client={client} io={io} frame={frame} self={self} teamId={teamId} />;
}
