import { type Connector, connectorsOn } from "@nd-factory/contracts/connectors";
import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { Activity, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { generatePath, Link, type Location, useHref, useLocation, useNavigate, useSearchParams } from "react-router";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { FrameState, ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey, type Translator } from "../i18n/translate.ts";
import { myWorkPath, projectsPath, routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { LocationAt } from "./shared/location-at.tsx";
import { writingHere } from "../ui/draft.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { AuditScreen } from "./audit.tsx";
import { headerAfterSettings, settingsAfterHeader } from "./frame/selected-team.ts";
import { TeamSwitch } from "./frame/team-switch.tsx";
import { teamChoices } from "./local/session-list.ts";
import { githubSettingsPath, inAppPath } from "../app/github-flow.ts";
import { GithubConnect, INSTALLATION_STATES, installationsSpec } from "./project-new-github.tsx";
import { incomingTransfersSpec } from "./project-transfer-row.tsx";
import { SettingsPlaceContext } from "./settings/attention.ts";
import type { Secret } from "./secret-parts.tsx";
import { SecretList } from "./secrets.tsx";
import { SecretTransfer } from "./secret-transfer.tsx";
import { countItem, type SettingsItem, SettingsFrame } from "./settings/settings-frame.tsx";
import { forgetInvitation, rememberInvitation } from "./setup/opened-invitation.ts";
import { SetupContext } from "./setup/setup-feed.ts";
import { ReasonField } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { SecretNames } from "./shared/secret-names.tsx";
import { ActionNotes, AskDialog, errorsOf, KeptNote, ListState as SharedListState, rowsOf } from "./shared/settings-parts.tsx";
import { TeamConnectors } from "./team-connectors.tsx";
import { CreateTeamEntry } from "./team-create.tsx";
import { type UsageSummary, UsageScreen } from "./usage.tsx";

// R9 設定の「チーム」。名前・メンバーと招待・GitHub との接続・プロジェクト（件数と受け入れ待ちの数と、一覧（R27）へのリンクだけ）・コネクタ・シークレット・利用量と上限・監査ログを
// 項目に並べる（users-and-teams.md の「フロントの決まり」、web-settings.md の「設定」）。一番上に、開いているチームの名前と自分の役割を出し、
// 押すとヘッダーと同じ切り替えでチームを替え・作れる。選んでいるチームはヘッダーとそろえる。
// オフラインでは「読めない」ページで、つながっていない端末で開いても中身を出さない。割り当てを受け入れるは確定待ちの操作で、
// 表示したまま接続が切れたときだけ確定待ちに置ける（web-data.md の「操作の 3 つの扱い」）。メンバーには操作を出さず読むだけ（決定 120）。
// 招待のリンク（クエリパラメータ invitation）から開いたときは、チームの中身を読まず、招待を受ける操作だけを出す（#28 の詳細設計の「R9 の招待のリンク」）

type Team = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "teams.get" }>>, { ok: true }>["item"];
type Seat = ListRow<"seats.list">;
type Invitation = ListRow<"invitations.list">;
type Project = ListRow<"projects.list">;
type Installation = ListRow<"github_installations.list">;
type Detail = { team: Team | null; seats: Seat[] };
type SeatRole = Seat["role"];

const ROLE_KEYS: Record<SeatRole, MessageKey> = { owner: "screens.team.roles.owner", member: "screens.team.roles.member" };

const INVITATION_STATES: Record<Invitation["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  pending: { tone: "waiting", key: "screens.team.invitationStates.pending" },
  accepted: { tone: "done", key: "screens.team.invitationStates.accepted" },
  withdrawn: { tone: "neutral", key: "screens.team.invitationStates.withdrawn" },
  expired: { tone: "stopped", key: "screens.team.invitationStates.expired" },
};

const teamPath = (teamId: string) => generatePath(routePath("R9"), { teamId });
// チームの区分の項目を開く URL
const itemPath = (teamId: string, query: Readonly<Record<string, string>>) => `${teamPath(teamId)}?${new URLSearchParams(query)}`;

// 主の読み出しと別に並べて読む一覧の状態。読めなかったときの文言はチームのページのもの
function ListState({ rows, emptyKey, children }: { rows: unknown[] | "loading" | "unread"; emptyKey: MessageKey; children: ReactNode }) {
  return (
    <SharedListState rows={rows} emptyKey={emptyKey} unreadKey="screens.team.items.unread">
      {children}
    </SharedListState>
  );
}

// ---- 招待のリンク ----

// 招待の状態の理由は、受けられない理由と次にすることが違うので、理由のコードの文で出す（#4 の設計の決定 5）
const INVITATION_STATE_REASONS: ReadonlySet<string> = new Set(["invitation_accepted", "invitation_withdrawn", "invitation_expired"]);

// 招待を受けるが拒まれたときの文。別の利用者宛て・無い招待（404）とほかの 409 は、理由を分けずに「使えない」にする
function acceptRejectedKey(status: number, reason: string): MessageKey {
  const unusable = status === 404 || (status === 409 && !INVITATION_STATE_REASONS.has(reason));
  return unusable ? "screens.team.invitation.unusable" : reasonKey(reason);
}

type InvitationProps = { client: RouteClient<"R9">; io: ScreenIo; frameClient: RouteClient<"frame"> | undefined; teamId: string; invitationId: string };

// 招待を受ける操作だけを出す。招かれた人はまだ席を持たないので、役割を見ず、チームの中身と管理の操作を読まず出さない。
// 受けて加わったら（枠の一覧は書いた後の読み直しの表が読み直す）、invitation を外した R9 を開く（そこからは一般のレイアウトと役割の判定に乗る）
function InvitationAccept({ client, io, frameClient, teamId, invitationId }: InvitationProps) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const action = useSettingsAction(client, io, {
    returnTo: `${location.pathname}${location.search}`,
    failed: "screens.team.states.failed",
    ...(frameClient === undefined ? {} : { frame: frameClient }),
    rejectedKey: acceptRejectedKey,
    changedIsDone: true,
  });
  const online = io.online();
  // 途中で離れても、始まりの選択からここへ戻れるように覚える
  const { chooseStart } = useContext(SetupContext);
  const startOn = useContext(FeatureFlagsContext).get("first_guide") === true;
  const userId = io.auth.current()?.userId;
  useEffect(() => {
    if (startOn && userId !== undefined) rememberInvitation({ userId, teamId, invitationId });
  }, [startOn, userId, teamId, invitationId]);
  const accept = () =>
    action.run(
      "invitations.accept",
      {},
      { ids: { invitation_id: invitationId, team_id: teamId } },
      "screens.team.states.joined",
      () => {
        forgetInvitation();
        // 参加したチームで始める手順を続ける。前に選んだ始まりは残さない
        if (startOn) chooseStart(null);
        void navigate(teamPath(teamId), { replace: true });
      },
      (reason) => {
        if (reason === "not_found" || INVITATION_STATE_REASONS.has(reason)) forgetInvitation();
        return false;
      },
    );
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
      <AskDialog action={action} />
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
          <TextField label={t("fields.teams_update.name.label")} value={name} onChange={setName} errorKey={errors["name"]} saved={team.name} />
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

// チームを消す（teams.delete。users-and-teams.md の「退会とチームの削除」）。持ち主にだけ出す。消すものの一覧を出し、確認の後に消す。
// プロジェクトが残る間は API が 409 team_has_projects で断るので、押せなくして先にすることを書く。消したら設定の「アカウント」へ移る
type DeleteTeamProps = {
  team: Team;
  seats: readonly Seat[];
  invitations: Invitation[] | "loading" | "unread";
  installations: Installation[] | "loading" | "unread";
  projects: Project[] | "loading" | "unread";
  action: SettingsAction;
  online: boolean;
};

function DeleteTeamSection({ team, seats, invitations, installations, projects, action, online }: DeleteTeamProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  const count = (rows: unknown[] | "loading" | "unread") => (Array.isArray(rows) ? String(rows.length) : "—");
  const blocked = !Array.isArray(projects) || projects.length > 0;
  const remove = () => {
    setAsking(false);
    action.run("teams.delete", {}, { ids: { team_id: team.team_id }, check: { version: team.version } }, "screens.team.states.deleted", () => void navigate(routePath("R14"), { replace: true }));
  };
  const items = (
    <ul data-part="delete-list">
      <li>{t("settings.team.deleteItems.seats", { count: seats.length })}</li>
      <li>{t("settings.team.deleteItems.invitations", { count: count(invitations) })}</li>
      <li>{t("settings.team.deleteItems.github", { count: count(installations) })}</li>
      <li>{t("settings.team.deleteItems.others")}</li>
    </ul>
  );
  return (
    <section aria-label={t("settings.team.delete")} data-section="delete-team">
      <p>{t("settings.team.deleteLead", { name: team.name })}</p>
      {items}
      <p className="nd-note">{t("settings.team.deleteKept")}</p>
      {Array.isArray(projects) && projects.length > 0 ? (
        <p className="nd-note" role="note" data-part="delete-blocked">
          {t("settings.team.deleteBlocked", { names: projects.map((p) => p.name).join(" ・ ") })}
        </p>
      ) : null}
      <Button needsConnection={!online} disabled={action.busy || blocked} onClick={() => setAsking(true)}>
        {t("settings.team.deleteAction")}
      </Button>
      <ConfirmDialog reason="lost" open={asking} danger title={t("settings.team.deleteTitle")} body={t("settings.team.deleteBody", { name: team.name })} confirmLabel={t("settings.team.deleteAction")} onConfirm={remove} onClose={() => setAsking(false)}>
        {items}
      </ConfirmDialog>
    </section>
  );
}

// 席の一覧。メンバーにも全員の席を出す。持ち主にだけ、役割を変える・外す（確認）を出す。
// 自分の席を変えた・外したときは、枠の役割と場所の一覧（teams.list）も読み直す。読み直さないと古い役割のまま持ち主の操作が残る
type SeatsProps = { client: RouteClient<"R9">; io: ScreenIo; returnTo: string; team: Team; seats: readonly Seat[]; owner: boolean; action: SettingsAction; online: boolean; self: string | null };
function SeatsSection({ client, io, returnTo, team, seats, owner, action, online, self }: SeatsProps) {
  const { t } = useI18n();
  const [removing, setRemoving] = useState<Seat | null>(null);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  // 呼び名が無ければアカウントの表示（API が持ち主にだけ返す）、それも無ければ利用者の ID の末尾で見分ける
  const nameOf = (seat: Seat) => seat.display_name || seat.account_label || t("screens.team.items.noName", { id: seat.user_id.slice(-6) });
  const ids = (seat: Seat) => ({ team_id: team.team_id, user_id: seat.user_id });
  const changeRole = (seat: Seat) => {
    const role: SeatRole = seat.role === "owner" ? "member" : "owner";
    action.run("seats.update", { role }, { ids: ids(seat), check: { version: seat.version } }, "screens.team.states.roleChanged");
  };
  const remove = () => {
    if (removing === null) return;
    const checked = errorsOf("seats.delete", { reason });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    setRemoving(null);
    setReason("");
    action.run("seats.delete", checked.values, { ids: ids(removing), check: { version: removing.version } }, "screens.team.states.removed");
  };
  return (
    <section aria-label={t("screens.team.sections.seats")} data-section="seats">
      <h2>{t("screens.team.sections.seats")}</h2>
      <ul className="nd-queue">
        {seats.map((s) => (
          <li key={s.user_id} className="nd-queue-row" data-seat={s.user_id}>
            <span>{nameOf(s)}</span>
            {s.user_id === self ? <span className="nd-note">{t("screens.team.items.you")}</span> : null}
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
        reason="needs_others"
        open={removing !== null}
        title={t("screens.team.remove.title")}
        body={t("screens.team.remove.body", { name: removing === null ? "" : nameOf(removing) })}
        confirmLabel={t("screens.team.actions.remove")}
        onConfirm={remove}
        onClose={() => setRemoving(null)}
      >
        {removing === null ? null : <SecretNames {...{ client, io, returnTo }} target={{ op: "given_secrets.list", item: ids(removing) }} lead="screens.team.remove.givenSecrets" />}
        <ReasonField id="nd-seat-remove-reason" label={t("fields.seats_delete.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
      </ConfirmDialog>
    </section>
  );
}

// 招待のリンク。招いた人へ渡す
function useInvitationLink(teamId: string): (invitationId: string) => string {
  const base = useHref(teamPath(teamId));
  return (invitationId) => new URL(`${base}?${new URLSearchParams({ invitation: invitationId })}`, window.location.origin).href;
}

// リンクをクリップボードへ写す。写せたかを返す
const copyText = (text: string): Promise<boolean> => navigator.clipboard?.writeText(text).then(() => true, () => false) ?? Promise.resolve(false);

// 持ち主が招いた人へ渡す招待のリンク。写せない環境でも手で選べるように、リンクの文字も出す
function InvitationLink({ link }: { link: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = () => void copyText(link).then(setCopied);
  return (
    <>
      <code data-part="invitation-link">{link}</code>
      <Button onClick={copy}>{t("screens.team.actions.copyLink")}</Button>
      {copied ? (
        <span className="nd-note" role="status">
          {t("screens.team.states.linkCopied")}
        </span>
      ) : null}
    </>
  );
}

type InvitationsProps = { team: Team; invitations: Invitation[] | "loading" | "unread"; owner: boolean; action: SettingsAction; online: boolean };

// 招待の一覧。持ち主にだけ、人を招く欄と、待っている招待のリンク・取り下げを出す。
// 招く欄は項目の中に置き、「招待してリンクをコピー」の 1 つのボタンで招いてリンクを写す（fewer-actions.md の T1）。
// 取り下げはもう一度招待すれば戻せるので、確かめずにすぐ行う（確認の一覧の 13）
function InvitationsSection({ team, invitations, owner, action, online }: InvitationsProps) {
  const { t } = useI18n();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<SeatRole>("member");
  const [errors, setErrors] = useState<FieldErrors>({});
  const linkOf = useInvitationLink(team.team_id);

  const invite = () => {
    const checked = errorsOf("invitations.create", { email, role });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    action.run("invitations.create", checked.values, { ids: { team_id: team.team_id } }, "screens.team.states.invited", (item) => {
      setEmail("");
      const id = item["invitation_id"];
      if (typeof id !== "string") return;
      void copyText(linkOf(id)).then((copied) => action.setNote({ key: copied ? "screens.team.states.invitedCopied" : "screens.team.states.invitedNotCopied", alert: false }));
    });
  };
  const withdraw = (target: Invitation) =>
    action.run("invitations.delete", {}, { ids: { team_id: team.team_id, invitation_id: target.invitation_id } }, "screens.team.states.withdrawn");

  return (
    <section aria-label={t("screens.team.sections.invitations")} data-section="invitations">
      <h2>{t("screens.team.sections.invitations")}</h2>
      {owner ? (
        <div data-part="invite">
          <p className="nd-note">{t("screens.team.invite.body")}</p>
          <TextField label={t("fields.invitations_create.email.label")} value={email} onChange={setEmail} errorKey={errors["email"]} />
          <SelectField
            label={t("fields.invitations_create.role.label")}
            value={role}
            options={(["member", "owner"] as const).map((r) => ({ value: r, label: t(ROLE_KEYS[r]) }))}
            onChange={(value) => setRole(value === "owner" ? "owner" : "member")}
          />
          <p>
            <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={invite}>
              {t("screens.team.actions.inviteAndCopy")}
            </Button>
          </p>
        </div>
      ) : null}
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
                  <>
                    <InvitationLink link={linkOf(i.invitation_id)} />
                    <Button needsConnection={!online} disabled={action.busy} onClick={() => withdraw(i)}>
                      {t("screens.team.actions.withdraw")}
                    </Button>
                  </>
                ) : null}
              </li>
            );
          })}
      </ListState>
      {owner && Array.isArray(invitations) && invitations.some((i) => i.state === "pending") ? <p className="nd-note">{t("screens.team.withdraw.note")}</p> : null}
    </section>
  );
}

type TeamBodyProps = {
  client: RouteClient<"R9">;
  io: ScreenIo;
  frame: FrameState;
  self: string | null;
  teamId: string;
  // 書きかけを残したままチームを替えるときに呼ぶ
  onKeep: () => void;
  // 前のチームに残した書きかけの知らせ。無ければ null
  kept: ReactNode;
};

// 一番上の、開いているチームの名前と自分の役割。チームが 1 つでも出す。押すとヘッダーの切り替えと同じ部品で一覧を開き、
// 末尾に「チームを作る」を置く（web-settings.md の「設定」）。開いているチームが枠の一覧に無ければ出さない
function TeamPicker({ client, io, frame, teamId, onSelect }: Pick<TeamBodyProps, "client" | "io" | "frame" | "teamId"> & { onSelect: (teamId: string) => void }) {
  const { t } = useI18n();
  const teams = frame.teams;
  if (teams === null || !teams.some((x) => x.team_id === teamId)) return null;
  const roleOf = (id: string) => {
    const role = teams.find((x) => x.team_id === id)?.my_role;
    return role === undefined ? null : t(role === "owner" ? "settings.team.roles.owner" : "settings.team.roles.member");
  };
  return (
    <div className="nd-settings-selector" data-part="team-select">
      <TeamSwitch
        className="nd-settings-team"
        teams={teamChoices(teams, [])}
        selected={teamId}
        all={false}
        noteOf={roleOf}
        onSelect={(next) => {
          if (next !== null) onSelect(next);
        }}
        owned={[]}
        createTeam={<CreateTeamEntry client={client} io={io} online={io.online()} />}
      />
    </div>
  );
}

// 開いているチームを替える。開いている項目は保つ。書きかけの入力があれば、確かめずに替え、前のチームの欄を残す（onKeep。確認の一覧の 15）。
// ヘッダーで選んだチームへ移り、設定で替えたチームをヘッダーにも選ぶ。ヘッダーが「すべてのチーム」なら替えない
function useTeamSwitch(teamId: string, onKeep: () => void) {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const header = useContext(SettingsPlaceContext).header;
  const selected = header?.selected ?? null;
  const select = header?.select;
  const picked = header?.picked ?? null;
  const open = search.get("item");
  const request = (next: string) => {
    if (next === teamId) return;
    if (writingHere()) onKeep();
    void navigate(itemPath(next, open === null ? {} : { item: open }));
  };
  // 開いたときに残っていた選びには従わず、その後にヘッダーで選んだときだけ移る
  const seen = useRef(picked);
  useEffect(() => {
    if (picked === seen.current) return;
    seen.current = picked;
    const next = picked === null ? null : settingsAfterHeader(picked.teamId, teamId);
    if (next !== null) request(next);
  });
  const aligned = useRef<string | null>(null);
  useEffect(() => {
    if (aligned.current === teamId || select === undefined) return;
    aligned.current = teamId;
    const want = headerAfterSettings(selected, teamId);
    if (want !== selected) select(want);
  }, [teamId, selected, select]);
  return { request };
}

// GitHub との接続。結んだ GitHub App の導入の一覧と、持ち主にだけ導入を結ぶ欄を出す
function GithubSection({ client, io, frame, teamId, solo, installations, owner, onLinked }: Pick<TeamBodyProps, "client" | "io" | "frame" | "teamId"> & { solo: boolean; installations: Installation[] | "loading" | "unread"; owner: boolean; onLinked: () => void }) {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  // ほかのページから来たときの戻り先。接続が終わったら戻る
  const from = useSearchParams()[0].get("back");
  const back = inAppPath(from) ? from : undefined;
  const finish = () => {
    onLinked();
    if (back !== undefined) void navigate(back);
  };
  return (
    <section data-section="github">
      {owner ? null : <p className="nd-note">{t("settings.team.githubMember")}</p>}
      <ListState rows={installations} emptyKey="screens.projectNew.empty.installations">
        {Array.isArray(installations) &&
          installations.map((i) => (
            <li key={i.installation_id} className="nd-queue-row" data-installation={i.account}>
              <span>{i.account}</span>
              <StatusBadge tone={INSTALLATION_STATES[i.state].tone} labelKey={INSTALLATION_STATES[i.state].key} />
              <span className="nd-note">{t("settings.team.repositoryCount", { count: i.repositories.length })}</span>
            </li>
          ))}
      </ListState>
      {owner ? <GithubConnect client={client} io={io} teamId={teamId} returnTo={`${pathname}?item=github`} ready={frame.deviceOpening !== true} onLinked={finish} back={githubSettingsPath(teamId, back)} /> : null}
      {solo ? (
        <p>
          <Link to={myWorkPath}>{t("settings.team.backToWork")}</Link>
        </p>
      ) : null}
    </section>
  );
}

// 主の読み出し（チームと席）
const detailSpec = (teamId: string, returnTo: string): ReadSpec<"R9", Detail> => ({
  reads: [
    { op: "teams.get", item: { team_id: teamId } },
    { op: "seats.list", item: { team_id: teamId }, pages: "all" },
  ],
  offline: "unreadable",
  returnTo,
  select: (parts) => ({ team: (parts["teams.get"] ?? null) as Team | null, seats: (parts["seats.list"] ?? []) as Seat[] }),
});

const invitationsSpec = (teamId: string, returnTo: string): ReadSpec<"R9", Invitation[]> => ({
  reads: [{ op: "invitations.list", item: { team_id: teamId }, pages: "all" }],
  offline: "unreadable",
  returnTo,
  select: (parts) => (parts["invitations.list"] ?? []) as Invitation[],
});

const projectsSpec = (teamId: string, returnTo: string): ReadSpec<"R9", Project[]> => ({
  reads: [{ op: "projects.list", item: {}, pages: "all" }],
  offline: "unreadable",
  returnTo,
  // 見られるプロジェクトのうち、このチームに割り当てたものだけを出す
  select: (parts) => ((parts["projects.list"] ?? []) as Project[]).filter((p) => p.team_id === teamId),
});

// 主の読み出しはチームと席。招待・プロジェクト・受け入れ待ち・GitHub App の導入は別の組にして並べて読む（1 つの組の読み出しは順に送るため）
function useTeamReads(client: RouteClient<"R9">, io: ScreenIo, teamId: string, returnTo: string) {
  const main = useScreenRead(useMemo(() => detailSpec(teamId, returnTo), [teamId, returnTo]), client, io);
  const invitations = useScreenRead(useMemo(() => invitationsSpec(teamId, returnTo), [teamId, returnTo]), client, io);
  const projects = useScreenRead(useMemo(() => projectsSpec(teamId, returnTo), [teamId, returnTo]), client, io);
  const transfers = useScreenRead(useMemo(() => incomingTransfersSpec<"R9">(teamId, returnTo), [teamId, returnTo]), client, io);
  const github = useScreenRead(useMemo(() => installationsSpec<"R9">(teamId, returnTo), [teamId, returnTo]), client, io);
  const reloadMain = main.reload;
  const reloadInvitations = invitations.reload;
  const reloadProjects = projects.reload;
  const reloadTransfers = transfers.reload;
  // 読めなかったときの「再試行」と、確定待ちの件が片付いたときに、どの組も読み直す
  const reload = useCallback(() => {
    reloadMain();
    reloadInvitations();
    reloadProjects();
    reloadTransfers();
  }, [reloadMain, reloadInvitations, reloadProjects, reloadTransfers]);
  return {
    main,
    reload,
    transfers: rowsOf(transfers),
    invitations: rowsOf(invitations),
    // 読み直している間は、前に読んだ一覧（作る前の「ありません」など）を出さず、読み込み中にする
    projects: projects.reloading ? ("loading" as const) : rowsOf(projects),
    installations: rowsOf(github),
    reloadInstallations: github.reload,
  };
}

type TeamReads = ReturnType<typeof useTeamReads>;

// 読めたチームの項目を作る材料
type TeamView = Pick<TeamBodyProps, "client" | "io" | "frame" | "self" | "teamId"> &
  Omit<TeamReads, "main" | "reload"> & {
    t: Translator;
    returnTo: string;
    role: ReturnType<FrameState["role"]>;
    owner: boolean;
    online: boolean;
    action: SettingsAction;
    team: Team;
    seats: Seat[];
    connectors: readonly Connector[];
    usage: UsageSummary | null;
    setUsage: (usage: UsageSummary | null) => void;
    secrets: readonly Secret[] | null;
    setSecrets: (secrets: readonly Secret[] | null) => void;
  };

// 件数の後に、待っているものがあればその件数を添える
const countAndWaiting = (count: string, waiting: number, waitingText: (count: number) => string): string => (waiting > 0 ? `${count} ・ ${waitingText(waiting)}` : count);

function membersItem({ client, io, returnTo, self, t, team, seats, invitations, owner, action, online }: TeamView): SettingsItem {
  const pending = owner && Array.isArray(invitations) ? invitations.filter((i) => i.state === "pending").length : 0;
  return {
    id: "members",
    title: "settings.team.members",
    state: "done",
    value: countAndWaiting(t("settings.team.memberCount", { count: seats.length }), pending, (count) => t("settings.team.invitingCount", { count })),
    body: (
      <>
        <SeatsSection {...{ client, io, returnTo }} team={team} seats={seats} owner={owner} action={action} online={online} self={self} />
        {team.solo === true ? <p className="nd-note">{t("settings.team.soloMembers")}</p> : <InvitationsSection team={team} invitations={invitations} owner={owner} action={action} online={online} />}
      </>
    ),
  };
}

function githubItem({ client, io, frame, teamId, t, team, installations, owner, reloadInstallations }: TeamView): SettingsItem {
  const active = Array.isArray(installations) ? installations.filter((i) => i.state === "active") : null;
  return {
    id: "github",
    title: "settings.team.github",
    ...countItem(active?.length ?? null, t("settings.team.githubNone"), () => (active ?? []).map((i) => i.account).join(" ・ ")),
    body: <GithubSection client={client} io={io} frame={frame} teamId={teamId} solo={team.solo === true} installations={installations} owner={owner} onLinked={reloadInstallations} />,
  };
}

function projectsItem({ teamId, t, projects, transfers, owner }: TeamView): SettingsItem {
  const incoming = owner && Array.isArray(transfers) ? transfers.length : 0;
  const link = { to: projectsPath(teamId), label: "settings.team.openProjects" } as const;
  if (!Array.isArray(projects)) return { id: "projects", title: "settings.team.projects", state: null, value: projects === "loading" ? t("common.loading") : null, link };
  return {
    id: "projects",
    title: "settings.team.projects",
    state: projects.length === 0 ? "unset" : "done",
    value: countAndWaiting(t("settings.team.projectCount", { count: projects.length }), incoming, (count) => t("settings.team.incomingCount", { count })),
    link,
  };
}

// トグル connectors が Off の間は、設定の枠が項目ごと出さない（settings/served-items.ts）
function connectorsItem({ client, io, returnTo, teamId, t, owner, connectors }: TeamView): SettingsItem {
  return {
    id: "connectors",
    group: "settings.team.external",
    title: "settings.team.connectors",
    state: null,
    value: t(connectors.length === 0 ? "screens.connectors.team.none" : "settings.team.connectorCount", { count: connectors.length }),
    body: <TeamConnectors {...{ client, io, teamId, returnTo, owner }} types={connectors} />,
  };
}

function secretsItem({ client, io, frame, returnTo, teamId, t, owner, secrets, setSecrets }: TeamView): SettingsItem {
  return {
    id: "secrets",
    group: "settings.team.external",
    title: "settings.secrets.title",
    ...countItem(secrets?.length ?? null, t("settings.secrets.none"), (count) => t("settings.secrets.count", { count })),
    body: (
      <>
        <SecretList {...{ client, io, frame, returnTo }} holder={{ holder: "team", team_id: teamId }} editable={owner} onList={setSecrets} />
        {/* PC から転送して登録するのは、登録できる持ち主だけ */}
        {owner ? <SecretTransfer {...{ client, io, frame, returnTo }} holder={{ holder: "team", team_id: teamId }} /> : null}
      </>
    ),
  };
}

function teamItems(view: TeamView): SettingsItem[] {
  const { client, io, role, frame, self, teamId, t, team, seats, invitations, installations, projects, owner, action, online, usage, setUsage } = view;
  const routed = { client, io, role, frame, self };
  return [
    {
      id: "name",
      title: "settings.team.name",
      state: "done",
      value: team.name,
      body: <NameSection key={`${team.team_id}:${team.version}`} team={team} owner={owner} action={action} online={online} />,
    },
    membersItem(view),
    githubItem(view),
    projectsItem(view),
    connectorsItem(view),
    secretsItem(view),
    {
      id: "usage",
      title: "settings.team.usage",
      state: usage?.state ?? null,
      value: usage?.value ?? null,
      body: <UsageScreen {...routed} params={{ teamId }} onSummary={setUsage} />,
    },
    {
      id: "audit",
      title: "settings.team.audit",
      state: null,
      value: t(owner ? "settings.team.auditOwner" : "settings.team.auditMember"),
      body: <AuditScreen {...routed} params={{ teamId }} />,
    },
    // チームを消すのは持ち主だけ。メンバーには項目を出さない（決定 120）
    ...(owner
      ? [
          {
            id: "delete",
            title: "settings.team.delete",
            state: null,
            value: t("settings.team.deleteValue"),
            body: <DeleteTeamSection team={team} seats={seats} invitations={invitations} installations={installations} projects={projects} action={action} online={online} />,
          } satisfies SettingsItem,
        ]
      : []),
  ];
}

// 項目を出せない間に代わりに出す状態。読めていれば null
function unreadState(read: TeamReads["main"], reload: () => void): ReactNode {
  switch (read.kind) {
    case "loading":
      return <Loading />;
    case "error":
      return <ErrorNotice code="unavailable" onRetry={reload} />;
    case "notFound":
    case "empty":
    case "held":
      return <EmptyState kind="notFound" nextTo="/" />;
    case "offline":
      return <EmptyState kind="offlineNotCached" nextTo="/" />;
    case "rows":
      return read.value.team === null ? <EmptyState kind="offlineNotCached" nextTo="/" /> : null;
  }
}

function TeamBody({ client, io, frame, self, teamId, onKeep, kept }: TeamBodyProps) {
  const { t } = useI18n();
  const location = useLocation();
  const switching = useTeamSwitch(teamId, onKeep);
  const selector = <TeamPicker client={client} io={io} frame={frame} teamId={teamId} onSelect={switching.request} />;
  // 項目を開くと検索の値（?item=）が変わるので、読み直さないよう戻り先は path だけにする
  const returnTo = location.pathname;
  const { main, reload, ...lists } = useTeamReads(client, io, teamId, returnTo);
  // 書いた後の読み直し（このページの組・枠の一覧）は、書いた後の読み直しの表に任せる
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.team.states.failed" });
  const role = frame.role(null);
  const owner = role === "owner";
  const online = io.online();
  const connectors = connectorsOn(useContext(FeatureFlagsContext));
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [secrets, setSecrets] = useState<readonly Secret[] | null>(null);
  const detail = main.kind === "rows" ? main.value : null;
  const team = detail?.team ?? null;
  let body;
  if (detail === null || team === null) {
    // 読めていない間も、見出しと区分のタブは出す
    body = <SettingsFrame tab="team" teamId={teamId} selector={selector} notice={unreadState(main, reload)} items={[]} />;
  } else {
    const items = teamItems({ client, io, frame, self, teamId, ...lists, t, returnTo, role, owner, online, action, team, seats: detail.seats, connectors, usage, setUsage, secrets, setSecrets });
    body = (
      <div data-state="rows">
        <SettingsFrame
          tab="team"
          teamId={teamId}
          selector={selector}
          notice={
            <>
              {kept}
              {owner ? null : (
                <p className="nd-note" role="note" data-part="owner-only">
                  {t("settings.team.ownerOnly")}
                </p>
              )}
              <ActionNotes action={action} online={online} />
            </>
          }
          items={items}
        />
      </div>
    );
  }

  return (
    <>
      {body}
      <AskDialog action={action} />
    </>
  );
}

// 書きかけを残したまま替えた前のチームと、そのときの URL
type KeptTeam = { teamId: string; location: Location };

export function TeamScreen({ client, io, frame, self, params, frameClient }: RouteScreenProps<"R9"> & { frameClient?: RouteClient<"frame"> }) {
  const [search] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const teamId = params["teamId"] ?? "";
  const invitation = search.get("invitation");
  const [kept, setKept] = useState<KeptTeam | null>(null);
  // 残したチームへ戻ったら、残した欄をそのまま出す。残した直後（まだ移る前）には消さないよう、チームが替わったときだけ見る
  const before = useRef(teamId);
  useEffect(() => {
    if (before.current !== teamId && kept?.teamId === teamId) setKept(null);
    before.current = teamId;
  }, [kept, teamId]);
  if (invitation !== null) {
    return <InvitationAccept key={invitation} client={client} io={io} frameClient={frameClient} teamId={teamId} invitationId={invitation} />;
  }
  const away = kept !== null && kept.teamId !== teamId ? kept : null;
  const restore = () => {
    if (away !== null) void navigate(`${away.location.pathname}${away.location.search}`, { state: away.location.state });
  };
  const note = away === null ? null : <KeptNote bodyKey="settings.kept.switched" onRestore={restore} />;
  // チームごとに欄を作り、替えたら前のチームの書きかけを残さない。書きかけがあれば前のチームの欄を隠して残し（Activity は隠した間の効果を止める）、
  // そのときの URL のまま描く。値はページの状態にだけあり、端末に保存しない（確認の一覧の 15）
  const bodies = away === null ? [teamId] : [away.teamId, teamId];
  return (
    <>
      {bodies.map((id) => (
        <Activity key={id} mode={id === teamId ? "visible" : "hidden"}>
          <LocationAt location={id === teamId ? location : away!.location}>
            <TeamBody client={client} io={io} frame={frame} self={self} teamId={id} onKeep={() => setKept({ teamId: id, location })} kept={id === teamId ? note : null} />
          </LocationAt>
        </Activity>
      ))}
    </>
  );
}
