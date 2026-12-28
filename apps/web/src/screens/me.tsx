import { CONVERSATION_LANGUAGES, type ConversationLanguage, type GuideMode } from "@nd-factory/contracts/values";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { generatePath, Link, useLocation } from "react-router";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { ListRow, RouteScreenProps } from "../app/operations.ts";
import type { SelfResult } from "../app/session-client.ts";
import { type I18n, useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { openModal } from "../ui/open-modal.ts";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { FieldError, TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { AllowedDomainList } from "./me-allowed-domains.tsx";
import { GuideModeChoice } from "./me-guide-mode.tsx";
import { LocalBrowserList } from "./me-local-browsers.tsx";
import { type AuthSetup, AuthSetupPanel, missingCount, useAuthSetup } from "./me-ndf-auth-setup.tsx";
import { NotificationTargets } from "./me-notifications.tsx";
import { PLUGIN_SECRET_VIEWS, type PluginCounts, PluginList, PluginsAndSecrets } from "./me-plugins.tsx";
import { SecretTransfer } from "./secret-transfer.tsx";
import type { Secret } from "./secret-parts.tsx";
import { SecretList } from "./secrets.tsx";
import { countItem, type SettingsItem, SettingsFrame } from "./settings/settings-frame.tsx";
import { mergedTitle } from "./settings/settings-index.ts";
import { projectNameOf } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, type ScreenReadView, useScreenRead, valueOf } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskConfirm, AskDialog, ReadList } from "./shared/settings-parts.tsx";
import { untilCleanup } from "./shared/until-cleanup.ts";
import { useWriter } from "./shared/use-writer.ts";
import type { PressAsk, SubmitContext, WriteOutcome } from "./shared/write.ts";
import { CreateTeam } from "./team-create.tsx";
import { MyWork } from "./work/my-work.tsx";
import { ThemePicker } from "./frame/theme-choice.tsx";

// R14 設定の「アカウント」。一般（利用者の表示・呼び名と言語と時刻帯・配色テーマ・進め方）・サインインの手段・NDF の認証（#895）・通知先・許可されたドメイン・手元の Chrome（フロントの名前は「PC の Chrome」）・プラグインとシークレット（フィーチャートグル plugins が Off の間は「シークレット」だけ）・委任（フロントの名前は Personal Access Token。サーバーの側ができるまで settings/served-items.ts が隠す）・所属チーム・ndf-home を項目に並べる
// （users-and-teams.md の「フロントの決まり」、web-settings.md の「設定」）。手元のマシンは R19 の「自分のマシン」にある。
// サインインの手段をつなぐ流れ（linkLogin）と今のログインの連携の解除（unlinkCurrent）は起動の組み立ての入口へ渡し、
// 書き込みの部品（write.ts）を通さない（#28 の設計文書の「R14 の利用者の表示の移行」）

/** 利用者の表示の出所。本番は起動が users.get で読んだ結果、ダミーは users.get の見本 */
export type SelfSource = { kind: "boot"; self: SelfResult } | { kind: "read" };

/**
 * 今のセッションのログインを外す入口。外した後のサインアウトの手順まで入口が持つ。
 * kept はサインインのまま止まった（フロントは一覧を読み直して messages を出す）
 */
export type UnlinkCurrent = (
  login: Pick<Login, "idp" | "subject" | "bound_auth_time">,
) => Promise<{ kind: "kept"; messages: readonly MessageKey[] } | { kind: "signed_out" | "stopped" | "unavailable" }>;

type Idp = "google" | "github";
type Locale = "ja" | "en";

/** 保存したアカウントの設定のうち、フロント全体の出し方を決める値。conversationLanguage は音声入力の認識の言語に使う */
export type DisplaySettings = { locale: Locale; timeZone: string; conversationLanguage?: ConversationLanguage };

/** つなぐ流れの段。confirm_ready はサーバーが照合したつなぐアカウントを持つ */
export type LinkFlow =
  | { id: string; stage: "exchanging" }
  // move は、つなぐアカウントが別の利用者に結ばれているときだけ持つ。remaining が空なら確定でログインを移し、空でなければ移せない（#720）
  | { id: string; stage: "confirm_ready"; idp: Idp; accountLabel: string; move?: { remaining: readonly MoveBlocker[] } }
  | { id: string; stage: "confirming" }
  | { id: string; stage: "linked" }
  // cancelled は利用者が IdP で断った。refused は IdP か Cognito が認可のエラーを返した
  | { id: string; stage: "failed"; reason: "already_linked" | "account_unidentifiable" | "login_not_movable" | "link_invalid" | "cancelled" | "refused" };

/** ログインの移しを止める、移しの元の利用者に残っているもの */
type MoveBlocker = "teams" | "machines" | "logins" | "delegations" | "notices" | "other";

/** サインインの手段をつなぐ入口。resume は連携の戻り先から戻った後と、R14 を読み込み直した後に呼ぶ */
export type LinkLogin = {
  start(idp: Idp): Promise<"redirected" | "unavailable">;
  resume(): Promise<LinkFlow | null>;
  confirm(flowId: string): Promise<LinkFlow | null>;
  cancel(flowId: string): Promise<void>;
};

export type MeProps = Omit<RouteScreenProps<"R14">, "self"> & {
  self: SelfSource;
  // フロントの設定の値の、サインインに出す IdP の一覧。つなぐ候補はこの中のまだ結んでいない IdP
  idps: readonly Idp[];
  // Web Push の公開鍵。設定していない設置では無く、この端末を通知先に足せない
  webPushPublicKey?: string;
  unlinkCurrent?: UnlinkCurrent;
  linkLogin?: LinkLogin;
  // 保存した言語と時刻帯を、フロント全体へ反映する
  onSettings?: (settings: DisplaySettings) => void;
  // 2 つの入口が端末の保存先を自分で持つ（本番）。偽なら、端末のデータを使えないときに押せなくする
  ownStorage?: boolean;
  // 退会が確定した後に呼ぶ。本番はサインアウトの手順を始める（端末のデータを消し、サインインのページへ移る）
  onDeleted?: () => void;
};

type SelfRow = {
  user_id: string;
  display_name: string;
  locale: Locale;
  // 対話の言語（セッションの AI が応答する言語）。選んでいなければフロントの表示の言語が返る
  conversation_language: ConversationLanguage;
  time_zone: string;
  // 進め方。この欄を知らない前の版が端末に残した控えには無い
  guide_mode?: GuideMode;
  created_at: string;
  logins: Login[];
  // ndf-home のリポジトリのプロジェクト。登録していなければ無い
  work_project_id?: string;
  version: number;
};
type Login = { idp: Idp; subject: string; account_label: string; is_current: boolean; bound_auth_time: string; delete_pending: boolean };
type Delegation = ListRow<"delegations.list">;

const IDP_KEYS: Record<Idp, MessageKey> = { google: "screens.me.idps.google", github: "screens.me.idps.github" };

const LOCALES: readonly { value: Locale; key: MessageKey }[] = [
  { value: "ja", key: "screens.me.locales.ja" },
  { value: "en", key: "screens.me.locales.en" },
];

const DELEGATION_STATES: Record<Delegation["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  active: { tone: "running", key: "screens.me.delegations.states.active" },
  revoked: { tone: "neutral", key: "screens.me.delegations.states.revoked" },
  expired: { tone: "neutral", key: "screens.me.delegations.states.expired" },
};
const KINDS = ["read", "run", "manage"] as const;
const KIND_KEYS: Record<(typeof KINDS)[number], MessageKey> = {
  read: "screens.me.delegations.kinds.read",
  run: "screens.me.delegations.kinds.run",
  manage: "screens.me.delegations.kinds.manage",
};

// 期限の選択肢（1 時間〜30 日。既定は 7 日。docs/nd-factory/detail/api.md の「委任」）
const HOUR_MS = 3_600_000;
const EXPIRES = [
  { value: "1h", ms: HOUR_MS, key: "screens.me.delegations.expiresIn.1h" },
  { value: "1d", ms: 24 * HOUR_MS, key: "screens.me.delegations.expiresIn.1d" },
  { value: "7d", ms: 7 * 24 * HOUR_MS, key: "screens.me.delegations.expiresIn.7d" },
  { value: "30d", ms: 30 * 24 * HOUR_MS, key: "screens.me.delegations.expiresIn.30d" },
] as const satisfies readonly { value: string; ms: number; key: MessageKey }[];

const FAILED_KEYS: Record<Extract<LinkFlow, { stage: "failed" }>["reason"], MessageKey> = {
  already_linked: "screens.me.link.alreadyLinked",
  account_unidentifiable: "screens.me.link.accountUnidentifiable",
  login_not_movable: "screens.me.link.notMovable",
  link_invalid: "screens.me.link.linkInvalid",
  cancelled: "screens.me.link.cancelled",
  refused: "screens.me.link.refused",
};

const MOVE_BLOCKER_KEYS: Record<MoveBlocker, MessageKey> = {
  teams: "screens.me.link.remaining.teams",
  machines: "screens.me.link.remaining.machines",
  logins: "screens.me.link.remaining.logins",
  delegations: "screens.me.link.remaining.delegations",
  notices: "screens.me.link.remaining.notices",
  other: "screens.me.link.remaining.other",
};

const BLOCKED_REASON: MessageKey = "errors.reason.login_delete_in_progress";

// 操作の間は押せなくし、投げたら操作できなかったと出す
async function whileBusy(setBusy: (busy: boolean) => void, setNote: (note: MessageKey | null) => void, work: () => Promise<void>): Promise<void> {
  setBusy(true);
  try {
    await work();
  } catch {
    setNote("screens.me.failed");
  } finally {
    setBusy(false);
  }
}

// 書き込みの結果の文言。確定のほかは理由か共通の文を出す
function noteOf(outcome: WriteOutcome): MessageKey | null {
  switch (outcome.kind) {
    case "confirmed":
    case "pending":
    case "queued":
    case "aborted":
      return null;
    case "rejected":
      return reasonKey(outcome.reason);
    case "offline":
      return "common.needsConnection";
    case "busy":
      return "write.busy";
    case "resume":
      return "write.resume.note";
    case "unconfirmed":
      return "screens.decision.states.unconfirmed";
    default:
      return "screens.me.failed";
  }
}

export function MeScreen(props: MeProps) {
  const { client, io, self } = props;
  const { t } = useI18n();
  // 項目を開くと検索の値（?item=）が変わるので、読み直さないよう戻り先は path だけにする
  const returnTo = useLocation().pathname;

  const userSpec = useMemo(
    (): ReadSpec<"R14", SelfRow | null> => ({
      reads: [{ op: "users.get", item: {} }],
      snapshot: { kind: "self", targetId: "self" },
      offline: "readable",
      returnTo,
      select: (parts) => (parts["users.get"] ?? null) as SelfRow | null,
    }),
    [returnTo],
  );
  const user = useScreenRead(userSpec, client, io);
  const row = valueOf(user);
  const notices = useState<number | null>(null);
  const domains = useState<number | null>(null);
  const browsers = useState<number | null>(null);
  // 有効なプラグインの数と、入れた数。読めていなければ null
  const plugins = useState<PluginCounts | null>(null);
  const secrets = useState<readonly Secret[] | null>(null);
  const delegations = useState<number | null>(null);
  const authSetup = useAuthSetup(client, io);
  const merged = mergedTitle("secrets", useContext(FeatureFlagsContext));

  if (row === null) {
    const notice = (
      <>
        {self.kind === "boot" ? <BootIdentity self={self.self} /> : null}
        <UnreadSelf booted={self.kind === "boot"} user={user} />
      </>
    );
    return (
      <div>
        <SettingsFrame tab="me" notice={notice} items={[]} />
      </div>
    );
  }
  const place: ItemPlace = { ...props, t, returnTo, user, row };
  return (
    // 呼び名を決めていなければ未設定の状態（#28 の設計の「いつもある設定を読む」）
    <div data-state={row.display_name === "" ? "unset" : "rows"}>
      <SettingsFrame
        tab="me"
        notice={null}
        items={[
          profileItem(place),
          loginsItem(place),
          authItem(place, authSetup),
          notificationsItem(place, notices),
          domainsItem(place, domains),
          browsersItem(place, browsers),
          secretsItem(place, merged, plugins, secrets),
          delegationsItem(place, delegations),
          teamsItem(place),
          workItem(place),
          deleteItem(place),
        ]}
      />
    </div>
  );
}

/** 利用者を読めないときの表示。起動が読んだ利用者（本番）は、識別の表示を出したまま読み直しを出す */
function UnreadSelf({ booted, user }: { booted: boolean; user: ScreenReadView<SelfRow | null> }) {
  const { t } = useI18n();
  if (booted) {
    if (user.kind === "loading") return <p className="nd-note">{t("common.loading")}</p>;
    return (
      <section data-part="settings-error" role="alert">
        <p>{t(reasonKey("unavailable"))}</p>
        <Button onClick={user.reload}>{t("common.retry")}</Button>
      </section>
    );
  }
  switch (user.kind) {
    case "loading":
      return <Loading />;
    case "error":
      return <ErrorNotice code="unavailable" onRetry={user.reload} />;
    case "notFound":
    case "held":
      return <EmptyState kind="notFound" nextTo="/" />;
    default:
      return <EmptyState kind="offlineNotCached" nextTo="/" />;
  }
}

// ---- 項目の行と中身 ----

/** 項目が分け合う、部品の引数と、読めた利用者 */
type ItemPlace = MeProps & { t: I18n["t"]; returnTo: string; user: ScreenReadView<SelfRow | null>; row: SelfRow };
/** 中身が読んだ値を行に出すための、MeScreen が持つ状態 */
type ItemRead<T> = readonly [T | null, (value: T | null) => void];

function profileItem({ client, io, self, onSettings, t, returnTo, user, row }: ItemPlace): SettingsItem {
  const locale = LOCALES.find((l) => l.value === row.locale)?.key ?? "screens.me.locales.ja";
  return {
    id: "profile",
    title: "settings.me.profile",
    state: row.display_name === "" ? "unset" : "done",
    value: [row.display_name || t("settings.me.noName"), t(locale), row.time_zone].join(" ・ "),
    body: (
      <>
        {self.kind === "boot" ? <BootIdentity self={self.self} /> : <Identity userId={row.user_id} since={row.created_at} />}
        <Profile {...{ row, client, io, returnTo, onSettings }} reload={user.reload} />
        <GuideModeChoice {...{ client, io, returnTo }} read={user} row={row} />
      </>
    ),
  };
}

function loginsItem({ client, io, idps, unlinkCurrent, linkLogin, ownStorage = false, t, returnTo, user, row }: ItemPlace): SettingsItem {
  return {
    id: "logins",
    title: "settings.me.logins",
    state: "done",
    value: row.logins.map((l) => `${t(IDP_KEYS[l.idp])}（${l.account_label}）`).join(" ・ "),
    body: <Logins logins={row.logins} {...{ client, io, returnTo, idps, unlinkCurrent, linkLogin, ownStorage }} reload={user.reload} />,
  };
}

function authItem({ client, io, t }: ItemPlace, setup: AuthSetup): SettingsItem {
  const missing = io.online() ? missingCount(setup) : null;
  return {
    id: "auth",
    title: "settings.machines.auth.title",
    // 足りなくても要対応にはしない（account-auth.md の「足りない認証の求め方」）
    state: missing === null ? null : missing === 0 ? "done" : "unset",
    value: missing === null ? null : missing === 0 ? t("settings.authSetup.none") : t("settings.authSetup.missing", { count: missing }),
    body: <AuthSetupPanel {...{ client, io, setup }} />,
  };
}

function notificationsItem({ client, io, webPushPublicKey, t }: ItemPlace, [notices, setNotices]: ItemRead<number>): SettingsItem {
  return {
    id: "notifications",
    title: "settings.me.notifications",
    ...countItem(notices, t("settings.me.notificationsNone"), (count) => t("settings.me.notificationsCount", { count })),
    body: <NotificationTargets {...{ client, io }} publicKey={webPushPublicKey} onCount={setNotices} />,
  };
}

function domainsItem({ client, io, t }: ItemPlace, [domains, setDomains]: ItemRead<number>): SettingsItem {
  return {
    id: "domains",
    title: "settings.me.domains",
    ...countItem(domains, t("settings.me.domainsNone"), (count) => t("settings.me.domainsCount", { count })),
    body: <AllowedDomainList {...{ client, io }} onCount={setDomains} />,
  };
}

function browsersItem({ client, io, t }: ItemPlace, [browsers, setBrowsers]: ItemRead<number>): SettingsItem {
  return {
    id: "browsers",
    title: "settings.me.browsers",
    ...countItem(browsers, t("settings.me.browsersNone"), (count) => t("settings.me.browsersCount", { count })),
    body: <LocalBrowserList {...{ client, io }} onCount={setBrowsers} />,
  };
}

/** シークレットの項目。merged は、プラグインとまとめるときの名前 */
function secretsItem({ client, io, frame, t, returnTo }: ItemPlace, merged: MessageKey | null, [plugins, setPlugins]: ItemRead<PluginCounts>, [secrets, setSecrets]: ItemRead<readonly Secret[]>): SettingsItem {
  return {
    // トグルの値が後から届いてもシークレットの中身を作り直さないよう、まとめた後も同じ id にする
    id: "secrets",
    ...(merged === null
      ? { title: "settings.secrets.title", ...countItem(secrets?.length ?? null, t("settings.secrets.none"), (count) => t("settings.secrets.count", { count })) }
      : { title: merged, views: PLUGIN_SECRET_VIEWS, ...mergedCounts(t, plugins, secrets) }),
    body: (
      <PluginsAndSecrets
        plugins={merged === null ? null : <PluginList {...{ client, io }} onCount={setPlugins} />}
        secrets={
          <>
            <SecretList {...{ client, io, frame, returnTo }} holder={{ holder: "user" }} editable onList={setSecrets} />
            <SecretTransfer {...{ client, io, frame, returnTo }} holder={{ holder: "user" }} />
          </>
        }
      />
    ),
  };
}

/** プラグインとシークレットをまとめた行の、状態と今の値。読めた方の件数だけを出す */
function mergedCounts(t: I18n["t"], plugins: PluginCounts | null, secrets: readonly Secret[] | null): Pick<SettingsItem, "state" | "value"> {
  const counts = [
    ...(plugins === null ? [] : [`${t("settings.me.plugins")} ${t("settings.me.pluginsCount", { count: plugins.enabled })}`]),
    ...(secrets === null ? [] : [`${t("settings.secrets.title")} ${t("settings.secrets.count", { count: secrets.length })}`]),
  ];
  const isAny = (plugins?.all ?? 0) + (secrets?.length ?? 0) > 0;
  return { state: isAny ? "done" : plugins === null || secrets === null ? null : "unset", value: counts.join(" ・ ") || null };
}

function delegationsItem({ client, io, frame, t, returnTo }: ItemPlace, [delegations, setDelegations]: ItemRead<number>): SettingsItem {
  return {
    id: "delegations",
    title: "settings.me.delegations",
    ...countItem(delegations, t("settings.me.delegationsCount", { count: 0 }), (count) => t("settings.me.delegationsCount", { count })),
    body: <Delegations {...{ client, io, frame, returnTo }} onCount={setDelegations} />,
  };
}

function teamsItem({ client, io, frame, t }: ItemPlace): SettingsItem {
  const { teams } = frame;
  return {
    id: "teams",
    title: "settings.me.teams",
    ...countItem(teams?.length ?? null, t("settings.attention.noTeam"), () => (teams ?? []).map((team) => team.name).join(" ・ ")),
    body: <MyTeams {...{ client, io, frame }} />,
  };
}

function workItem({ client, io, frame, onSettings, t, user, row }: ItemPlace): SettingsItem {
  const isRegistered = row.work_project_id !== undefined;
  return {
    id: "work",
    title: "settings.me.work",
    state: isRegistered ? "done" : "unset",
    value: t(isRegistered ? "settings.me.workRegistered" : "settings.me.workNone"),
    body: <MyWork {...{ client, io, frame, onSettings }} reload={user.reload} projectId={row.work_project_id ?? null} />,
  };
}

function deleteItem({ client, io, frame, onDeleted, t, row }: ItemPlace): SettingsItem {
  return {
    id: "delete",
    title: "settings.me.deleteAccount",
    state: null,
    value: t("settings.me.deleteAccountValue"),
    body: <DeleteAccount {...{ client, io, frame, row }} {...(onDeleted === undefined ? {} : { onDeleted })} />,
  };
}

/** 利用者の ID と、利用を始めた日時 */
function Identity({ userId, since }: { userId: string; since: string }) {
  const { t } = useI18n();
  return (
    <DetailList
      items={[
        { name: t("me.userId"), value: <code data-part="identity">{userId}</code> },
        { name: t("me.since"), value: <TimeText iso={since} mode="absolute" /> },
      ]}
    />
  );
}

/** 起動が読んだ利用者の表示（本番の mode） @internal */
export function BootIdentity({ self }: { self: SelfResult }) {
  if (self.kind !== "ok") return <ErrorNotice code={self.kind === "error" ? self.reason : "unauthorized"} />;
  return (
    <section data-part="boot-identity">
      <Identity userId={self.user.id} since={self.user.created_at} />
    </section>
  );
}

// ---- 所属チーム ----

// 席のあるチームの一覧。チームの区分を開く（持ち主は「管理」、メンバーは「表示」）・抜ける（確認）・チームを作る。
// 最後の持ち主は抜けられない（API が 409 last_owner で断り、理由の文を出す）。抜けたら枠の一覧を読み直す
function MyTeams({ client, io, frame }: Pick<MeProps, "client" | "io" | "frame">) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed" });
  const online = io.online();
  const [leaving, setLeaving] = useState<{ team_id: string; name: string } | null>(null);
  const leave = () => {
    if (leaving === null) return;
    const target = leaving;
    setLeaving(null);
    action.run("seats.leave", {}, { ids: { team_id: target.team_id } }, "settings.me.left");
  };
  const teams = frame.teams;
  return (
    <section data-section="my-teams">
      <ActionNotes action={action} online={online} />
      {teams === null ? (
        <p className="nd-note">{t("common.loading")}</p>
      ) : teams.length === 0 ? (
        <p>{t("settings.me.teamsLead")}</p>
      ) : (
        <ul className="nd-queue">
          {teams.map((team) => (
            <li key={team.team_id} className="nd-queue-row" data-team={team.team_id}>
              <span>{team.name}</span>
              <span className="nd-note">{t(team.my_role === "owner" ? "screens.team.roles.owner" : "screens.team.roles.member")}</span>
              <Link className="nd-link-block" to={generatePath(routePath("R9"), { teamId: team.team_id })}>
                {t(team.my_role === "owner" ? "settings.me.manage" : "settings.me.view")}
              </Link>
              {team.solo === true ? (
                <span className="nd-note">{t("settings.team.solo")}</span>
              ) : (
                <Button needsConnection={!online} disabled={action.busy} onClick={() => setLeaving(team)}>
                  {t("settings.me.leave")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <CreateTeam action={action} online={online} defaultName="" />
      <ConfirmDialog
        reason="needs_others"
        open={leaving !== null}
        title={t("settings.me.leaveTitle")}
        body={t("settings.me.leaveBody", { name: leaving?.name ?? "" })}
        confirmLabel={t("settings.me.leave")}
        onConfirm={leave}
        onClose={() => setLeaving(null)}
      />
      <AskDialog action={action} />
    </section>
  );
}

// ---- 退会 ----

// 退会（users.delete。users-and-teams.md の「退会とチームの削除」）。消すものと残すものの一覧を出し、確認の後に消す。
// オーナーが自分だけのチームがあれば API が 409 last_owner で断るので、持ち主のチームを先に挙げて、先にすることを書く。
// 確定したら onDeleted（本番はサインアウトの手順）を呼ぶ。つながっていないときは押せない（取り消せない操作を確定待ちに置かない）
function DeleteAccount({ client, io, frame, row, onDeleted }: Pick<MeProps, "client" | "io" | "frame" | "onDeleted"> & { row: SelfRow }) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed" });
  const online = io.online();
  const [asking, setAsking] = useState(false);
  const teams = frame.teams ?? [];
  const owned = teams.filter((team) => team.my_role === "owner");
  const remove = () => {
    setAsking(false);
    action.run("users.delete", {}, { ids: {}, check: { version: row.version } }, "settings.me.deleted", () => onDeleted?.());
  };
  const items = (
    <ul data-part="delete-list">
      <li>{t("settings.me.deleteItems.profile")}</li>
      <li>{t("settings.me.deleteItems.logins", { labels: row.logins.map((l) => l.account_label).join(" ・ ") })}</li>
      <li>{teams.length === 0 ? t("settings.me.deleteItems.noTeams") : t("settings.me.deleteItems.teams", { names: teams.map((team) => team.name).join(" ・ ") })}</li>
      <li>{t("settings.me.deleteItems.machines")}</li>
      <li>{t("settings.me.deleteItems.others")}</li>
    </ul>
  );
  return (
    <section data-section="delete-account">
      <ActionNotes action={action} online={online} />
      <p>{t("settings.me.deleteLead")}</p>
      {items}
      <p className="nd-note">{t("settings.me.deleteKept")}</p>
      {owned.length > 0 ? (
        <p className="nd-note" role="note" data-part="owned-teams">
          {t("settings.me.deleteOwned", { names: owned.map((team) => team.name).join(" ・ ") })}
        </p>
      ) : null}
      <Button needsConnection={!online} disabled={action.busy} onClick={() => setAsking(true)}>
        {t("settings.me.deleteAction")}
      </Button>
      <ConfirmDialog reason="lost" open={asking} danger title={t("settings.me.deleteTitle")} body={t("settings.me.deleteBody")} confirmLabel={t("settings.me.deleteAction")} onConfirm={remove} onClose={() => setAsking(false)}>
        {items}
      </ConfirmDialog>
      <AskDialog action={action} />
    </section>
  );
}

// 項目の中身が受ける値
type SettingsProps = Pick<MeProps, "client" | "io" | "frame" | "idps" | "webPushPublicKey" | "unlinkCurrent" | "linkLogin" | "onSettings"> & {
  ownStorage: boolean;
  row: SelfRow;
  returnTo: string;
  reload: () => void;
};

// ---- 呼び名・言語・対話の言語・時刻帯 ----

// 対話の言語の表示の名前は、フロントの表示の言語で Intl から引く（言語を足すときに翻訳のファイルを書き換えない）
const conversationLanguageLabel = (locale: Locale, language: ConversationLanguage): string => new Intl.DisplayNames([locale], { type: "language", fallback: "code" }).of(language) ?? language;

// 時刻帯の一覧はブラウザーの IANA の名前。UTC と保存済みの名前は、一覧に無くても選べるようにする
const timeZonesWith = (current: string): string[] => [...new Set(["UTC", current, ...Intl.supportedValuesOf("timeZone")])];

type ProfileProps = Pick<SettingsProps, "row" | "client" | "io" | "returnTo" | "onSettings" | "reload">;

function Profile({ row, client, io, returnTo, onSettings, reload }: ProfileProps) {
  const { t, locale: shown } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });
  const online = io.online();
  const [name, setName] = useState(row.display_name);
  const [locale, setLocale] = useState(row.locale);
  const [conversationLanguage, setConversationLanguage] = useState(row.conversation_language);
  const [timeZone, setTimeZone] = useState(row.time_zone);
  const [errors, setErrors] = useState<FieldErrors>({});
  // 読み直して版が変わったら、欄をサーバーの値へ戻す
  useEffect(() => {
    setName(row.display_name);
    setLocale(row.locale);
    setConversationLanguage(row.conversation_language);
    setTimeZone(row.time_zone);
  }, [row.version, row.display_name, row.locale, row.conversation_language, row.time_zone]);
  useUnsaved(locale !== row.locale || conversationLanguage !== row.conversation_language || timeZone !== row.time_zone);
  const zones = useMemo(() => timeZonesWith(row.time_zone), [row.time_zone]);

  const save = () => {
    const values = { display_name: name, locale, conversation_language: conversationLanguage, time_zone: timeZone };
    const invalid = fieldErrorsOf(checkFields("users.update", values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    action.run("users.update", values, { ids: {}, check: { version: row.version } }, "screens.me.profile.saved", () =>
      onSettings?.({ locale, timeZone, conversationLanguage }),
    );
  };

  return (
    <section data-part="profile">
      <ActionNotes action={action} online={online} />
      <TextField label={t("fields.users_update.display_name.label")} value={name} onChange={setName} errorKey={errors["display_name"]} saved={row.display_name} />
      <SelectField
        label={t("fields.users_update.locale.label")}
        value={locale}
        options={LOCALES.map((l) => ({ value: l.value, label: t(l.key) }))}
        onChange={(v) => setLocale(v as Locale)}
      />
      <SelectField
        label={t("fields.users_update.conversation_language.label")}
        value={conversationLanguage}
        options={CONVERSATION_LANGUAGES.map((language) => ({ value: language, label: conversationLanguageLabel(shown, language) }))}
        onChange={(v) => setConversationLanguage(v as ConversationLanguage)}
      />
      <SelectField
        label={t("fields.users_update.time_zone.label")}
        value={timeZone}
        options={zones.map((zone) => ({ value: zone, label: zone }))}
        onChange={setTimeZone}
      />
      <p>
        <Button needsConnection={!online && io.device === null} disabled={action.busy} onClick={save}>
          {t("screens.me.profile.save")}
        </Button>
      </p>
      <AskDialog action={action} />
      {/* 配色テーマは選んだらすぐ出して保存するので、上の「設定を保存する」に含めない */}
      <ThemePicker />
    </section>
  );
}

// ---- サインインの手段 ----

type LoginsProps = Pick<SettingsProps, "client" | "io" | "idps" | "unlinkCurrent" | "linkLogin" | "ownStorage" | "returnTo" | "reload"> & {
  logins: readonly Login[];
};

// 409 login_delete_in_progress の案内。読み直した一覧で、解除が途中なのがどのログインかで分ける
function blockedMessage(logins: readonly Login[], target: Idp): { key: MessageKey; other?: Idp } {
  const other = logins.find((l) => l.delete_pending && l.idp !== target);
  if (other !== undefined) return { key: "screens.me.logins.blockedByOther", other: other.idp };
  const own = logins.some((l) => l.delete_pending && l.idp === target);
  return { key: own ? "screens.me.logins.blockedBySame" : "screens.me.logins.blockedDone" };
}

function Logins({ logins, client, io, returnTo, idps, unlinkCurrent, linkLogin, ownStorage, reload }: LoginsProps) {
  const { t } = useI18n();
  const writer = useWriter(client, io, { returnTo });
  const online = io.online();
  const currentNoteId = useId();
  // 外す側とつなぐ側の知らせ。最後の操作の 1 つだけを出すため、1 つの state で持つ
  const [shown, setShown] = useState<{ part: "unlink" | "link"; key: MessageKey } | null>(null);
  const setNote = (key: MessageKey | null) => setShown(key === null ? null : { part: "unlink", key });
  // 今のログインの連携の解除が、サインインのまま止まったときの案内
  const [kept, setKept] = useState<readonly MessageKey[]>([]);
  const [busy, setBusy] = useState(false);
  // 解除が確定していないログイン。before は押した時点の一覧で、読み直した後に案内を出す
  const [blocked, setBlocked] = useState<{ idp: Idp; before: readonly Login[] } | null>(null);
  // 最後の 1 つは外せない
  const removable = logins.length > 1;
  const stored = ownStorage || io.device !== null;
  const setLinkNote = useCallback((key: MessageKey | null) => {
    setShown(key === null ? null : { part: "link", key });
    setKept([]);
    setBlocked(null);
  }, []);
  const waiting = blocked === null || blocked.before === logins ? null : blockedMessage(logins, blocked.idp);

  // 連携の解除は、もう一度つなげば戻せるので確認を出さずにすぐ行う。今のログインならサインアウトすることは、押す前に行の中に書く（fewer-actions.md の「確認の一覧」3）
  const remove = (login: Login) => {
    setNote(null);
    setKept([]);
    setBlocked(null);
    return whileBusy(setBusy, setNote, async () => {
      if (login.is_current) {
        // 今のログインの連携の解除は入口へ渡す。成功の後のサインアウトは入口が行う
        const result = unlinkCurrent === undefined ? { kind: "unavailable" as const } : await unlinkCurrent(login);
        if (result.kind === "unavailable") setNote("screens.me.logins.unavailable");
        if (result.kind === "kept") {
          setNote(null);
          setKept(result.messages.filter((key) => key !== BLOCKED_REASON));
          if (result.messages.includes(BLOCKED_REASON)) setBlocked({ idp: login.idp, before: logins });
          reload();
        }
        return;
      }
      const ctx: SubmitContext = { ids: { idp: login.idp, subject: login.subject }, check: { bound_auth_time: login.bound_auth_time } };
      settle(await writer.submit("logins.delete", {}, ctx), login);
    });
  };

  // ログインの連携の解除は 2 回送っても結果が増えないので、照合できない間も聞かずに送る（press-check.ts）
  const settle = (outcome: WriteOutcome, login: Login) => {
    if (outcome.kind === "rejected" && outcome.reason === "login_delete_in_progress") {
      setNote(null);
      setBlocked({ idp: login.idp, before: logins });
    } else setNote(outcome.kind === "confirmed" ? "screens.me.logins.removed" : noteOf(outcome));
    if (outcome.kind === "confirmed" || outcome.kind === "rejected") reload();
  };

  const linked = new Set(logins.map((l) => l.idp));
  return (
    <section data-part="logins">
      <h2>{t("screens.me.logins.title")}</h2>
      {shown?.part !== "unlink" ? null : (
        <p className="nd-note" role="status">
          {t(shown.key)}
        </p>
      )}
      {kept.map((key) => (
        <p key={key} className="nd-note" role="status" data-part="unlink-kept">
          {t(key)}
        </p>
      ))}
      {waiting === null ? null : (
        <p className="nd-note" role="status" data-part="unlink-blocked">
          {t(waiting.key, waiting.other === undefined ? {} : { idp: t(IDP_KEYS[waiting.other]) })}
        </p>
      )}
      <ul className="nd-queue">
        {logins.map((login) => (
          <li key={login.idp} data-login={login.idp}>
            <span>{t(IDP_KEYS[login.idp])}</span>
            <span className="nd-note">{login.account_label}</span>
            {login.is_current ? <StatusBadge tone="running" labelKey="screens.me.logins.current" /> : null}
            {!removable || (login.is_current && unlinkCurrent === undefined) ? null : (
              <Button
                needsConnection={!online}
                disabled={busy || (login.is_current && !stored)}
                onClick={() => void remove(login)}
                aria-describedby={login.is_current ? currentNoteId : undefined}
              >
                {t("screens.me.logins.remove")}
              </Button>
            )}
            {login.is_current && removable && unlinkCurrent !== undefined ? (
              <span className="nd-note" id={currentNoteId}>
                {t("screens.me.logins.removeCurrentNote")}
              </span>
            ) : null}
            {login.delete_pending ? <span className="nd-note">{t("signout.unlink.deletePending")}</span> : null}
          </li>
        ))}
      </ul>
      {removable ? null : <p className="nd-note">{t("errors.reason.last_login")}</p>}
      {linkLogin === undefined ? null : (
        <LinkSection
          idps={idps.filter((idp) => !linked.has(idp))}
          linkLogin={linkLogin}
          online={online}
          stored={stored}
          note={shown?.part === "link" ? shown.key : null}
          setNote={setLinkNote}
          onLinked={reload}
          onUnlink={(idp) => {
            const login = logins.find((l) => l.idp === idp);
            if (login !== undefined) void remove(login);
          }}
        />
      )}
    </section>
  );
}

type LinkProps = {
  idps: readonly Idp[];
  linkLogin: LinkLogin;
  online: boolean;
  stored: boolean;
  note: MessageKey | null;
  setNote: (key: MessageKey | null) => void;
  onLinked: () => void;
  // つないだ結果の「連携を解除」。つないだ IdP の連携を外す
  onUnlink: (idp: Idp) => void;
};

type ReadyFlow = Extract<LinkFlow, { stage: "confirm_ready" }>;

// つなぐ流れ。新しくつなぐなら、戻ったらそのまま確定し、つないだアカウントの名前と「連携を解除」を結果に出す。
// 別のユーザーから移すときだけ、移しの元のユーザーが消えて戻せないので、確認のダイアログを出す（fewer-actions.md の「確認の一覧」4）。
// 戻った後にページを読み込み直しても、入口が返す段から続ける
function LinkSection({ idps, linkLogin, online, stored, note, setNote, onLinked, onUnlink }: LinkProps) {
  const { t } = useI18n();
  // 移すかを確かめている流れ
  const [ready, setFlow] = useState<ReadyFlow | null>(null);
  // 確定を送った流れの IdP とアカウント。つないだ結果に出す
  const [sent, setSent] = useState<{ idp: Idp; account: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // 結果の分からない送信が残っている。「もう一度」で同じ冪等キーのまま送り直す
  const [unsettled, setUnsettled] = useState(false);
  // つなぐアカウントが別の利用者に結ばれていて、その利用者に残っているものがあるため移せない。残っているものを並べて出す
  const [blocked, setBlocked] = useState<readonly MoveBlocker[] | null>(null);

  const settle = useCallback(
    function apply(next: LinkFlow | null): void {
      const remaining = next?.stage === "confirm_ready" ? (next.move?.remaining ?? []) : [];
      setBlocked(remaining.length > 0 ? remaining : null);
      // 移せない流れは確定へ進めないので、確認のダイアログを出さずに流れを捨てる
      if (next?.stage === "confirm_ready" && remaining.length > 0) {
        setFlow(null);
        setUnsettled(false);
        setNote(null);
        void linkLogin.cancel(next.id);
        return;
      }
      // 新しくつなぐなら確認を出さずに確定を送る。表示の名前が空なら、利用者がアカウントを見分けられないので確定しない
      if (next?.stage === "confirm_ready" && next.move === undefined && next.accountLabel !== "") {
        setFlow(null);
        setSent({ idp: next.idp, account: next.accountLabel });
        setUnsettled(true);
        setNote("screens.me.link.checking");
        void whileBusy(setBusy, setNote, async () => apply(await linkLogin.confirm(next.id)));
        return;
      }
      setFlow(next?.stage === "confirm_ready" ? next : null);
      setUnsettled(next?.stage === "exchanging" || next?.stage === "confirming");
      if (next === null) return;
      if (next.stage === "linked") {
        setNote("screens.me.link.linked");
        onLinked();
      } else if (next.stage === "failed") setNote(FAILED_KEYS[next.reason]);
      else if (next.stage === "confirm_ready") setNote(next.accountLabel === "" ? FAILED_KEYS.account_unidentifiable : null);
      else setNote("screens.me.link.checking");
    },
    [linkLogin, onLinked, setNote],
  );

  useEffect(() => {
    return untilCleanup(linkLogin.resume(), settle, () => setNote("screens.me.failed"));
  }, [linkLogin, settle, setNote]);

  const run = (send: () => Promise<void>) => whileBusy(setBusy, setNote, send);
  const start = (idp: Idp) =>
    void run(async () => {
      setNote(null);
      setBlocked(null);
      setSent(null);
      if ((await linkLogin.start(idp)) === "unavailable") setNote("screens.me.link.unavailable");
    });
  // 外す操作で知らせが消えても、結果の分からない送信が残る間は「もう一度」の理由を出す
  const message = note ?? (unsettled ? "screens.me.link.checking" : null);
  // 表示の名前が空なら、利用者がアカウントを見分けられないので確定の操作を出さない
  const confirmable = ready !== null && ready.accountLabel !== "";
  // つないだアカウントが分かれば、その名前と「連携を解除」を結果に出す
  const linkedTo = message === "screens.me.link.linked" ? sent : null;

  return (
    <div data-part="link">
      {message === null ? null : (
        <p className="nd-note" role="status" data-part="link-note">
          {linkedTo === null ? t(message) : t("screens.me.link.linkedAccount", { idp: t(IDP_KEYS[linkedTo.idp]), account: linkedTo.account })}
        </p>
      )}
      {linkedTo === null ? null : (
        <Button needsConnection={!online} disabled={busy} onClick={() => onUnlink(linkedTo.idp)} data-part="link-undo">
          {t("screens.me.logins.remove")}
        </Button>
      )}
      {blocked === null ? null : (
        <div role="status" data-part="link-blocked">
          <p className="nd-note">{t("screens.me.link.notMovable")}</p>
          <ul>
            {blocked.map((b) => (
              <li key={b}>{t(MOVE_BLOCKER_KEYS[b])}</li>
            ))}
          </ul>
        </div>
      )}
      {unsettled ? (
        <Button needsConnection={!online} disabled={busy} onClick={() => void run(async () => settle(await linkLogin.resume()))}>
          {t("common.retry")}
        </Button>
      ) : null}
      {idps.map((idp) => (
        <Button key={idp} needsConnection={!online} disabled={busy || !stored} onClick={() => start(idp)}>
          {t("screens.me.link.action", { idp: t(IDP_KEYS[idp]) })}
        </Button>
      ))}
      <ConfirmDialog
        reason="lost"
        open={confirmable}
        title={t("screens.me.link.title")}
        body={ready === null ? "" : t("screens.me.link.moveBody", { idp: t(IDP_KEYS[ready.idp]), account: ready.accountLabel })}
        confirmLabel={t("screens.me.link.confirm")}
        onConfirm={() => {
          if (ready === null) return;
          // 確定を送り始めたら確認のダイアログを閉じ、確かめている案内へ移す。結果を受けるまで「やめる」を出さない
          setFlow(null);
          setSent({ idp: ready.idp, account: ready.accountLabel });
          setNote("screens.me.link.checking");
          void run(async () => settle(await linkLogin.confirm(ready.id)));
        }}
        onClose={() => {
          if (ready === null) return;
          setFlow(null);
          void run(() => linkLogin.cancel(ready.id));
        }}
      />
    </div>
  );
}

// ---- 委任 ----

/** 発行の結果。token は閉じるまでこの値だけが持ち、閉じたら消す */
type Issued = { kind: "token"; token: string } | { kind: "lost" };

// onCount は、有効な委任の数を設定の項目の行へ返す。読めていなければ null
type DelegationsProps = Pick<MeProps, "client" | "io" | "frame"> & { returnTo: string; onCount?: (count: number | null) => void };

/** サーバーの側（#11）ができるまで設定に出ないので、テストが直に描く @internal */
export function Delegations({ client, io, frame, returnTo, onCount }: DelegationsProps) {
  const { t } = useI18n();
  const writer = useWriter(client, io, { returnTo });
  const spec = useMemo(
    (): ReadSpec<"R14", Delegation[]> => ({
      reads: [{ op: "delegations.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["delegations.list"] ?? []) as Delegation[],
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const online = io.online();
  const [issuing, setIssuing] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);
  // token を受け取れなかった委任。取り消すまで発行し直しのボタンを出さない
  const [lost, setLost] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Delegation | null>(null);
  const [note, setNote] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);

  // 照合できない間に聞いた発行。送るを押すと、押した値を新しいキーで送る（write.ts の ask）
  const [asked, setAsked] = useState<{ ask: PressAsk; values: IssueValues } | null>(null);

  const run = (send: () => Promise<WriteOutcome>, done: (item: Record<string, unknown>, outcome: WriteOutcome) => void, onAsk?: (ask: PressAsk) => void) => {
    setNote(null);
    return whileBusy(setBusy, setNote, async () => {
      const outcome = await send();
      if (outcome.kind === "confirmed") done((outcome.item["item"] ?? {}) as Record<string, unknown>, outcome);
      else if (outcome.kind === "ask" && onAsk !== undefined) onAsk(outcome.ask);
      else setNote(noteOf(outcome));
      if (outcome.kind === "confirmed" || outcome.kind === "rejected") read.reload();
    });
  };

  const issue = (values: IssueValues, anew = false) => {
    setIssuing(false);
    void run(
      () => (anew ? writer.startAnew({ op: "delegations.create", values, ctx: { ids: {} } }) : writer.submit("delegations.create", values, { ids: {} })),
      (item, outcome) => {
        const token = item["token"];
        // 送り直しの成功は token を null で返す。token を出せないので、取り消してから発行し直す案内を出す
        if (typeof token === "string" && !(outcome.kind === "confirmed" && outcome.tokenLost === true)) {
          setIssued({ kind: "token", token });
          return;
        }
        setIssued({ kind: "lost" });
        if (typeof item["delegation_id"] === "string") setLost(item["delegation_id"]);
      },
      (ask) => setAsked({ ask, values }),
    );
  };
  const revoke = (target: Delegation, values: { reason?: string }) => {
    setRevoking(null);
    void run(
      () => writer.submit("delegations.revoke", values, { ids: { delegation_id: target.delegation_id } }),
      () => {
        setNote("screens.me.delegations.revoked");
        if (lost === target.delegation_id) setLost(null);
      },
    );
  };

  const rows = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const active = rows === null ? null : rows.filter((d) => d.state === "active").length;
  useEffect(() => onCount?.(active), [active, onCount]);
  const lostActive = lost !== null && (rows ?? []).some((d) => d.delegation_id === lost && d.state === "active");

  return (
    <section data-part="delegations">
      <h2>{t("screens.me.delegations.title")}</h2>
      <p className="nd-note">{t("screens.me.delegations.lead")}</p>
      {note === null ? null : (
        <p className="nd-note" role="status">
          {t(note)}
        </p>
      )}
      {lostActive ? (
        <p className="nd-note" role="status">
          {t("screens.me.delegations.lostNote")}
        </p>
      ) : (
        <Button needsConnection={!online} disabled={busy} onClick={() => setIssuing(true)}>
          {t("screens.me.delegations.issue")}
        </Button>
      )}
      <ReadList read={read} emptyKey="screens.me.delegations.empty">
        {(rows) => (
          <ul className="nd-queue">
            {rows.map((d) => (
              <li key={d.delegation_id} data-delegation={d.delegation_id}>
                <span>{d.client_name}</span>
                <StatusBadge tone={DELEGATION_STATES[d.state].tone} labelKey={DELEGATION_STATES[d.state].key} />
                <span className="nd-note">
                  {t(KIND_KEYS[d.kind])}・{d.project_ids.map((p) => projectNameOf(frame, p)).join("・")}
                </span>
                <span className="nd-note">
                  {t("screens.me.delegations.expires")} <TimeText iso={d.expires_at} mode="absolute" />
                </span>
                <span className="nd-note">
                  {t("screens.me.delegations.lastUsed")}{" "}
                  {d.last_used_at === null ? t("screens.me.delegations.unused") : <TimeText iso={d.last_used_at} mode="relative" />}
                </span>
                {d.state === "active" ? (
                  <Button needsConnection={!online} disabled={busy} onClick={() => setRevoking(d)}>
                    {t("screens.me.delegations.revoke")}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </ReadList>
      {issuing ? <IssueDialog frame={frame} now={io.clock.epochMs()} onIssue={(values) => issue(values)} onClose={() => setIssuing(false)} /> : null}
      {asked === null ? null : (
        <AskConfirm
          ask={asked.ask}
          onSend={() => {
            setAsked(null);
            issue(asked.values, true);
          }}
          onClose={() => setAsked(null)}
        />
      )}
      {issued === null ? null : <IssuedDialog issued={issued} onClose={() => setIssued(null)} />}
      {revoking === null ? null : <RevokeDialog target={revoking} onRevoke={(v) => revoke(revoking, v)} onClose={() => setRevoking(null)} />}
    </section>
  );
}

type IssueValues = { client_name: string; kind: (typeof KINDS)[number]; project_ids: string[]; scope_local_machines: false; expires_at: string };

function IssueDialog({ frame, now, onIssue, onClose }: { frame: MeProps["frame"]; now: number; onIssue: (v: IssueValues) => void; onClose: () => void }) {
  const { t } = useI18n();
  const projects = [...(frame.projectTeams?.keys() ?? [])];
  const [name, setName] = useState("");
  const [kind, setKind] = useState<IssueValues["kind"]>("read");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [expires, setExpires] = useState<(typeof EXPIRES)[number]["value"]>("7d");
  const [errors, setErrors] = useState<FieldErrors>({});
  const groupId = useId();

  const confirm = () => {
    const ms = EXPIRES.find((e) => e.value === expires)!.ms;
    const values = { client_name: name, kind, project_ids: [...chosen], scope_local_machines: false as const, expires_at: new Date(now + ms).toISOString() };
    const invalid = fieldErrorsOf(checkFields("delegations.create", values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    onIssue(values);
  };
  const toggle = (id: string) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <FormDialog
      open
      title={t("screens.me.delegations.issueTitle")}
      body={t("screens.me.delegations.issueBody")}
      confirmLabel={t("screens.me.delegations.issueConfirm")}
      onConfirm={confirm}
      onClose={onClose}
    >
      <TextField label={t("fields.delegations_create.client_name.label")} value={name} onChange={setName} errorKey={errors["client_name"]} />
      <SelectField
        label={t("fields.delegations_create.kind.label")}
        value={kind}
        options={KINDS.map((k) => ({ value: k, label: t(KIND_KEYS[k]) }))}
        onChange={(v) => setKind(v as IssueValues["kind"])}
      />
      <fieldset className="nd-field" aria-describedby={errors["project_ids"] === undefined ? undefined : `${groupId}-error`}>
        <legend>{t("fields.delegations_create.project_ids.label")}</legend>
        {projects.map((p) => (
          <label key={p}>
            <input type="checkbox" checked={chosen.has(p)} onChange={() => toggle(p)} />
            {projectNameOf(frame, p)}
          </label>
        ))}
        <FieldError id={`${groupId}-error`} errorKey={errors["project_ids"]} />
      </fieldset>
      <SelectField
        label={t("fields.delegations_create.expires_at.label")}
        value={expires}
        options={EXPIRES.map((e) => ({ value: e.value, label: t(e.key) }))}
        onChange={(v) => setExpires(v as (typeof EXPIRES)[number]["value"])}
      />
    </FormDialog>
  );
}

/**
 * 発行の結果のダイアログ。token は 1 度だけ出し、写す操作を置く。閉じたら呼び出し元が値を消す
 * @internal
 */
export function IssuedDialog({ issued, onClose }: { issued: Issued; onClose: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [copied, setCopied] = useState(false);
  useUnsaved(true);
  useEffect(() => {
    openModal(ref.current);
    ref.current?.querySelector<HTMLElement>("button")?.focus();
  }, []);
  const copy = (token: string) =>
    void navigator.clipboard?.writeText(token).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  return (
    <dialog ref={ref} className="nd-dialog" role="dialog" aria-modal="true" aria-labelledby={heading} onCancel={onClose}>
      <h2 id={heading}>{t("screens.me.delegations.issuedTitle")}</h2>
      {issued.kind === "token" ? (
        <>
          <p>{t("screens.me.delegations.issuedBody")}</p>
          <p>
            <code data-part="token">{issued.token}</code>
          </p>
          {copied ? (
            <p className="nd-note" role="status">
              {t("screens.me.delegations.copied")}
            </p>
          ) : null}
        </>
      ) : (
        <p role="alert">{t("screens.me.delegations.tokenLost")}</p>
      )}
      <div className="nd-dialog-actions">
        {issued.kind === "token" ? <Button onClick={() => copy(issued.token)}>{t("screens.me.delegations.copy")}</Button> : null}
        <Button variant="primary" onClick={onClose}>
          {t("common.close")}
        </Button>
      </div>
    </dialog>
  );
}

function RevokeDialog({ target, onRevoke, onClose }: { target: Delegation; onRevoke: (v: { reason?: string }) => void; onClose: () => void }) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const confirm = () => {
    const values = reason === "" ? {} : { reason };
    const invalid = fieldErrorsOf(checkFields("delegations.revoke", values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    onRevoke(values);
  };
  return (
    <ConfirmDialog
      reason="lost"
      open
      title={t("screens.me.delegations.revokeTitle")}
      body={t("screens.me.delegations.revokeBody", { name: target.client_name })}
      confirmLabel={t("screens.me.delegations.revoke")}
      onConfirm={confirm}
      onClose={onClose}
    >
      <TextField label={t("fields.delegations_revoke.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
    </ConfirmDialog>
  );
}
