import collectorCompose from "@nd-factory/contracts/data/nd-relay-collector.compose.yaml?raw";
import collectorRun from "@nd-factory/contracts/data/nd-relay-collector-run.sh?raw";
import setupScript from "@nd-factory/contracts/data/nd-relay-container-setup.sh?raw";
import devCompose from "@nd-factory/contracts/data/nd-relay-dev.compose.yaml?raw";
import devComposeSetup from "@nd-factory/contracts/data/nd-relay-dev-compose-setup.sh?raw";
import devcontainerRestore from "@nd-factory/contracts/data/nd-relay-devcontainer-restore.sh?raw";
import devcontainerSave from "@nd-factory/contracts/data/nd-relay-devcontainer-save.sh?raw";
import devcontainerJson from "@nd-factory/contracts/data/nd-relay-devcontainer.json?raw";
import logsScript from "@nd-factory/contracts/data/nd-relay-logs.sh?raw";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import type { SelfResult } from "../app/session-client.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { collectedPlaces, type PlacementData, placementLabel } from "./local/group-sessions.ts";
import { machineNotices } from "./local/machine-notices.ts";
import { MachineDot, MachineNotices } from "./local/machine-status.tsx";
import { useForgetRemovedMachines } from "./local/session-cache.ts";
import { Command, SetupMachineDialog } from "./me-machine-setup.tsx";
import { NotificationTargets } from "./me-notifications.tsx";
import { projectNameOf, ReasonField } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog } from "./shared/settings-parts.tsx";
import { useHashTarget } from "./shared/hash-target.ts";
import { useWriter } from "./shared/use-writer.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";
import type { SubmitContext, WriteOutcome } from "./shared/write.ts";

// R14 自分の設定。利用者の表示・呼び名と言語と時刻帯・サインインの手段・委任・通知先・手元のマシン（users-and-teams.md の「画面の決まり」）。
// サインインの手段をつなぐ流れ（linkLogin）と今のログインの外し（unlinkCurrent）は起動の組み立ての入口へ渡し、
// 書き込みの部品（write.ts）を通さない（#28 の設計文書の「R14 の利用者の表示の移行」）

/** 利用者の表示の出所。本番は起動が users.get で読んだ結果、ダミーは users.get の見本 */
export type SelfSource = { kind: "boot"; self: SelfResult } | { kind: "read" };

/**
 * 今のセッションのログインを外す入口。外した後のサインアウトの手順まで入口が持つ。
 * kept はサインインのまま止まった（画面は一覧を読み直して messages を出す）
 */
export type UnlinkCurrent = (
  login: Pick<Login, "idp" | "subject" | "bound_auth_time">,
) => Promise<{ kind: "kept"; messages: readonly MessageKey[] } | { kind: "signed_out" | "stopped" | "unavailable" }>;

type Idp = "google" | "github";
type Locale = "ja" | "en";

/** 保存した自分の設定のうち、画面全体の出し方を決める値 */
export type DisplaySettings = { locale: Locale; timeZone: string };

/** つなぐ流れの段。confirm_ready はサーバーが照合したつなぐアカウントを持つ */
export type LinkFlow =
  | { id: string; stage: "exchanging" }
  | { id: string; stage: "confirm_ready"; idp: Idp; accountLabel: string }
  | { id: string; stage: "confirming" }
  | { id: string; stage: "linked" }
  // cancelled は利用者が IdP で断った。refused は IdP か Cognito が認可のエラーを返した
  | { id: string; stage: "failed"; reason: "already_linked" | "account_unidentifiable" | "link_invalid" | "cancelled" | "refused" };

/** サインインの手段をつなぐ入口。resume は連携の戻り先から戻った後と、R14 を読み込み直した後に呼ぶ */
export type LinkLogin = {
  start(idp: Idp): Promise<"redirected" | "unavailable">;
  resume(): Promise<LinkFlow | null>;
  confirm(flowId: string): Promise<LinkFlow | null>;
  cancel(flowId: string): Promise<void>;
};

export type MeProps = Omit<RouteScreenProps<"R14">, "self"> & {
  self: SelfSource;
  // 画面の設定の値の、サインインに出す IdP の一覧。つなぐ候補はこの中のまだ結んでいない IdP
  idps: readonly Idp[];
  // Web Push の公開鍵。設定していない設置では無く、この端末を通知先に足せない
  webPushPublicKey?: string;
  unlinkCurrent?: UnlinkCurrent;
  linkLogin?: LinkLogin;
  // 保存した言語と時刻帯を、画面全体へ反映する
  onSettings?: (settings: DisplaySettings) => void;
  // 2 つの入口が端末の保存先を自分で持つ（本番）。偽なら、端末のデータを使えないときに押せなくする
  ownStorage?: boolean;
};

type SelfRow = {
  user_id: string;
  display_name: string;
  locale: Locale;
  time_zone: string;
  created_at: string;
  logins: Login[];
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
  link_invalid: "screens.me.link.linkInvalid",
  cancelled: "screens.me.link.cancelled",
  refused: "screens.me.link.refused",
};

const BLOCKED_REASON: MessageKey = "errors.reason.login_delete_in_progress";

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

export function MeScreen({ client, io, frame, self, idps, webPushPublicKey, unlinkCurrent, linkLogin, onSettings, ownStorage = false }: MeProps) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;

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
  const row = user.kind === "rows" || user.kind === "empty" || user.kind === "offline" ? user.value : null;

  const settings = { client, io, frame, returnTo, idps, webPushPublicKey, unlinkCurrent, linkLogin, onSettings, ownStorage, reload: user.reload };
  let body;
  if (self.kind === "boot") {
    body = (
      <>
        <BootIdentity self={self.self} />
        {row === null ? (
          user.kind === "loading" ? (
            <p className="nd-note">{t("common.loading")}</p>
          ) : (
            <section data-part="settings-error" role="alert">
              <p>{t(reasonKey("unavailable"))}</p>
              <Button onClick={user.reload}>{t("common.retry")}</Button>
            </section>
          )
        ) : (
          <Settings row={row} {...settings} />
        )}
      </>
    );
  } else if (user.kind === "loading") body = <Loading />;
  else if (user.kind === "error") body = <ErrorNotice code="unavailable" onRetry={user.reload} />;
  else if (user.kind === "notFound" || user.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (row === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    body = (
      <section data-state={row.display_name === "" ? "unset" : "rows"}>
        <DetailList
          items={[
            { name: t("me.userId"), value: <code data-part="identity">{row.user_id}</code> },
            { name: t("me.since"), value: <TimeText iso={row.created_at} mode="absolute" /> },
          ]}
        />
        <Settings row={row} {...settings} />
      </section>
    );
  }

  return (
    <>
      <TopBar title={t("routes.me.title")} />
      {body}
    </>
  );
}

/** 起動が読んだ利用者の表示（本番の mode） @internal */
export function BootIdentity({ self }: { self: SelfResult }) {
  const { t } = useI18n();
  if (self.kind !== "ok") return <ErrorNotice code={self.kind === "error" ? self.reason : "unauthorized"} />;
  return (
    <section data-state="rows">
      <DetailList
        items={[
          { name: t("me.userId"), value: <code data-part="identity">{self.user.id}</code> },
          { name: t("me.since"), value: <TimeText iso={self.user.created_at} mode="absolute" /> },
        ]}
      />
    </section>
  );
}

type SettingsProps = Pick<MeProps, "client" | "io" | "frame" | "idps" | "webPushPublicKey" | "unlinkCurrent" | "linkLogin" | "onSettings"> & {
  ownStorage: boolean;
  row: SelfRow;
  returnTo: string;
  reload: () => void;
};

function Settings({ row, client, io, frame, returnTo, idps, webPushPublicKey, unlinkCurrent, linkLogin, onSettings, ownStorage, reload }: SettingsProps) {
  return (
    <>
      <Profile {...{ row, client, io, returnTo, onSettings, reload }} />
      <Logins logins={row.logins} {...{ client, io, returnTo, idps, unlinkCurrent, linkLogin, ownStorage, reload }} />
      <Delegations {...{ client, io, frame, returnTo }} />
      <NotificationTargets {...{ client, io }} publicKey={webPushPublicKey} />
      <LocalMachinesSettings {...{ client, io, frame }} />
    </>
  );
}

// ---- 呼び名・言語・時刻帯 ----

// 時刻帯の一覧はブラウザーの IANA の名前。UTC と保存済みの名前は、一覧に無くても選べるようにする
const timeZonesWith = (current: string): string[] => [...new Set(["UTC", current, ...Intl.supportedValuesOf("timeZone")])];

type ProfileProps = Pick<SettingsProps, "row" | "client" | "io" | "returnTo" | "onSettings" | "reload">;

function Profile({ row, client, io, returnTo, onSettings, reload }: ProfileProps) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });
  const online = io.online();
  const [name, setName] = useState(row.display_name);
  const [locale, setLocale] = useState(row.locale);
  const [timeZone, setTimeZone] = useState(row.time_zone);
  const [errors, setErrors] = useState<FieldErrors>({});
  // 読み直して版が変わったら、欄をサーバーの値へ戻す
  useEffect(() => {
    setName(row.display_name);
    setLocale(row.locale);
    setTimeZone(row.time_zone);
  }, [row.version, row.display_name, row.locale, row.time_zone]);
  const zones = useMemo(() => timeZonesWith(row.time_zone), [row.time_zone]);

  const save = () => {
    const values = { display_name: name, locale, time_zone: timeZone };
    const invalid = fieldErrorsOf(checkFields("users.update", values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    action.run("users.update", values, { ids: {}, check: { version: row.version } }, "screens.me.profile.saved", () =>
      onSettings?.({ locale, timeZone }),
    );
  };

  return (
    <section data-part="profile">
      <ActionNotes action={action} online={online} />
      <TextField label={t("fields.users_update.display_name.label")} value={name} onChange={setName} errorKey={errors["display_name"]} />
      <SelectField
        label={t("fields.users_update.locale.label")}
        value={locale}
        options={LOCALES.map((l) => ({ value: l.value, label: t(l.key) }))}
        onChange={(v) => setLocale(v as Locale)}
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
      <BlindDialog action={action} />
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
  const section = useHashTarget("logins");
  const writer = useWriter(client, io, { returnTo });
  const online = io.online();
  const [removing, setRemoving] = useState<Login | null>(null);
  // 外す側とつなぐ側の知らせ。最後の操作の 1 つだけを出すため、1 つの state で持つ
  const [shown, setShown] = useState<{ part: "unlink" | "link"; key: MessageKey } | null>(null);
  const setNote = (key: MessageKey | null) => setShown(key === null ? null : { part: "unlink", key });
  // 今のログインの外しが、サインインのまま止まったときの案内
  const [kept, setKept] = useState<readonly MessageKey[]>([]);
  const [busy, setBusy] = useState(false);
  // 解除が確定していないログイン。before は押した時点の一覧で、読み直した後に案内を出す
  const [blocked, setBlocked] = useState<{ idp: Idp; before: readonly Login[] } | null>(null);
  // 端末の記録を持たない構成で、確認を通してから新しく送る外し（write.ts の confirm-first）
  const [blind, setBlind] = useState<{ login: Login; ctx: SubmitContext } | null>(null);
  // 最後の 1 つは外せない
  const removable = logins.length > 1;
  const stored = ownStorage || io.device !== null;
  const setLinkNote = useCallback((key: MessageKey | null) => {
    setShown(key === null ? null : { part: "link", key });
    setKept([]);
    setBlocked(null);
  }, []);
  const waiting = blocked === null || blocked.before === logins ? null : blockedMessage(logins, blocked.idp);

  const remove = async (login: Login) => {
    setRemoving(null);
    setBusy(true);
    setNote(null);
    setKept([]);
    setBlocked(null);
    try {
      if (login.is_current) {
        // 今のログインの外しは入口へ渡す。成功の後のサインアウトは入口が行う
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
      settle(login, ctx, await writer.submit("logins.delete", {}, ctx));
    } catch {
      setNote("screens.me.failed");
    } finally {
      setBusy(false);
    }
  };

  const settle = (login: Login, ctx: SubmitContext, outcome: WriteOutcome) => {
    if (outcome.kind === "confirm-first") {
      setBlind({ login, ctx });
      return;
    }
    if (outcome.kind === "rejected" && outcome.reason === "login_delete_in_progress") {
      setNote(null);
      setBlocked({ idp: login.idp, before: logins });
    } else setNote(outcome.kind === "confirmed" ? "screens.me.logins.removed" : noteOf(outcome));
    if (outcome.kind === "confirmed" || outcome.kind === "rejected") reload();
  };

  const sendBlind = async () => {
    if (blind === null) return;
    const { login, ctx } = blind;
    setBlind(null);
    setBusy(true);
    try {
      settle(login, ctx, await writer.startAnew({ op: "logins.delete", values: {}, ctx }));
    } catch {
      setNote("screens.me.failed");
    } finally {
      setBusy(false);
    }
  };

  const linked = new Set(logins.map((l) => l.idp));
  return (
    <section ref={section} id="logins" data-part="logins">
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
                onClick={() => setRemoving(login)}
              >
                {t("screens.me.logins.remove")}
              </Button>
            )}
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
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        title={t("screens.me.logins.removeTitle")}
        body={t(removing?.is_current === true ? "screens.me.logins.removeCurrentBody" : "screens.me.logins.removeBody", {
          idp: removing === null ? "" : t(IDP_KEYS[removing.idp]),
        })}
        confirmLabel={t("screens.me.logins.remove")}
        onConfirm={() => removing !== null && void remove(removing)}
        onClose={() => setRemoving(null)}
      />
      <ConfirmDialog
        open={blind !== null}
        title={t("write.blind.title")}
        body={t("write.blind.body")}
        confirmLabel={t("write.blind.action")}
        onConfirm={() => void sendBlind()}
        onClose={() => setBlind(null)}
      />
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
};

// つなぐ流れ。戻った後に画面を読み込み直しても、入口が返す段から確認のダイアログを出し直す
function LinkSection({ idps, linkLogin, online, stored, note, setNote, onLinked }: LinkProps) {
  const { t } = useI18n();
  const [flow, setFlow] = useState<LinkFlow | null>(null);
  const [busy, setBusy] = useState(false);
  // 結果の分からない送信が残っている。「もう一度」で同じ冪等キーのまま送り直す
  const [unsettled, setUnsettled] = useState(false);

  const settle = useCallback(
    (next: LinkFlow | null) => {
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
    [onLinked, setNote],
  );

  useEffect(() => {
    let alive = true;
    void linkLogin.resume().then(
      (next) => alive && settle(next),
      () => alive && setNote("screens.me.failed"),
    );
    return () => {
      alive = false;
    };
  }, [linkLogin, settle, setNote]);

  const run = async (send: () => Promise<void>) => {
    setBusy(true);
    try {
      await send();
    } catch {
      setNote("screens.me.failed");
    } finally {
      setBusy(false);
    }
  };
  const start = (idp: Idp) =>
    void run(async () => {
      setNote(null);
      if ((await linkLogin.start(idp)) === "unavailable") setNote("screens.me.link.unavailable");
    });
  // 外す操作で知らせが消えても、結果の分からない送信が残る間は「もう一度」の理由を出す
  const message = note ?? (unsettled ? "screens.me.link.checking" : null);
  const ready = flow?.stage === "confirm_ready" ? flow : null;
  // 表示の名前が空なら、利用者がアカウントを見分けられないので確定の操作を出さない
  const confirmable = ready !== null && ready.accountLabel !== "";

  return (
    <div data-part="link">
      {message === null ? null : (
        <p className="nd-note" role="status" data-part="link-note">
          {t(message)}
        </p>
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
        open={confirmable}
        title={t("screens.me.link.title")}
        body={ready === null ? "" : t("screens.me.link.body", { idp: t(IDP_KEYS[ready.idp]), account: ready.accountLabel })}
        confirmLabel={t("screens.me.link.confirm")}
        onConfirm={() => {
          if (ready === null) return;
          // 確定を送り始めたら確認のダイアログを閉じ、確かめている案内へ移す。結果を受けるまで「やめる」を出さない
          setFlow(null);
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

type DelegationsProps = Pick<MeProps, "client" | "io" | "frame"> & { returnTo: string };

function Delegations({ client, io, frame, returnTo }: DelegationsProps) {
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
  const section = useHashTarget("delegations");
  const online = io.online();
  const [issuing, setIssuing] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);
  // token を受け取れなかった委任。取り消すまで発行し直しのボタンを出さない
  const [lost, setLost] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Delegation | null>(null);
  const [note, setNote] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (send: () => Promise<WriteOutcome>, done: (item: Record<string, unknown>, outcome: WriteOutcome) => void) => {
    setBusy(true);
    setNote(null);
    try {
      const outcome = await send();
      if (outcome.kind === "confirmed") done((outcome.item["item"] ?? {}) as Record<string, unknown>, outcome);
      else setNote(noteOf(outcome));
      if (outcome.kind === "confirmed" || outcome.kind === "rejected") read.reload();
    } catch {
      setNote("screens.me.failed");
    } finally {
      setBusy(false);
    }
  };

  const issue = (values: IssueValues) => {
    setIssuing(false);
    void run(
      () => writer.submit("delegations.create", values, { ids: {} }),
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
  const lostActive = lost !== null && (rows ?? []).some((d) => d.delegation_id === lost && d.state === "active");
  let list;
  if (read.kind === "loading") list = <p className="nd-note">{t("common.loading")}</p>;
  else if (read.kind === "offline") list = <p className="nd-note">{t("state.offlineNotCached")}</p>;
  else if (rows === null) {
    list = (
      <div role="alert">
        <p>{t(reasonKey("unavailable"))}</p>
        <Button onClick={read.reload}>{t("common.retry")}</Button>
      </div>
    );
  } else if (rows.length === 0) list = <p className="nd-note">{t("screens.me.delegations.empty")}</p>;
  else {
    list = (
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
    );
  }

  return (
    <section ref={section} id="delegations" data-part="delegations">
      <h2>{t("screens.me.delegations.title")}</h2>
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
      {list}
      {issuing ? <IssueDialog frame={frame} now={io.clock.epochMs()} onIssue={issue} onClose={() => setIssuing(false)} /> : null}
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
    <ConfirmDialog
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
          <label key={p} className="nd-check">
            <input type="checkbox" checked={chosen.has(p)} onChange={() => toggle(p)} />
            {projectNameOf(frame, p)}
          </label>
        ))}
        {errors["project_ids"] === undefined ? null : (
          <span className="nd-error" id={`${groupId}-error`}>
            {t(errors["project_ids"])}
          </span>
        )}
      </fieldset>
      <SelectField
        label={t("fields.delegations_create.expires_at.label")}
        value={expires}
        options={EXPIRES.map((e) => ({ value: e.value, label: t(e.key) }))}
        onChange={(v) => setExpires(v as (typeof EXPIRES)[number]["value"])}
      />
    </ConfirmDialog>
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
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    dialog.querySelector<HTMLElement>("button")?.focus();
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

// ---- 手元のマシン ----

type Machine = ListRow<"machines.list">;
type LocalSessionRow = ListRow<"local_sessions.list">;
type Download = ListRow<"machine_downloads.list">;
type Machines = { machines: Machine[]; sessions: LocalSessionRow[]; downloads: Download[] };
type RemovalKind = "no_longer_used" | "compromised";

const KEY_STORAGE_KEYS: Record<NonNullable<Machine["key_storage"]>, MessageKey> = {
  secure_enclave: "screens.me.machines.keyStorage.secure_enclave",
  tpm: "screens.me.machines.keyStorage.tpm",
  file: "screens.me.machines.keyStorage.file",
};
const COLLECTOR_KEYS: Record<NonNullable<Machine["collector_state"]>, MessageKey> = {
  running: "screens.me.machines.collector.running",
  not_running: "screens.me.machines.collector.not_running",
  docker_unavailable: "screens.me.machines.collector.docker_unavailable",
  not_used: "screens.me.machines.collector.not_used",
};
const SUSPENDED_KEYS: Record<NonNullable<Machine["suspended_reason"]>, MessageKey> = {
  token_reused: "screens.me.machines.suspendedReasons.token_reused",
  owner_reported: "screens.me.machines.suspendedReasons.owner_reported",
};
const REMOVAL_KEYS: Record<RemovalKind, MessageKey> = {
  no_longer_used: "screens.me.machines.removalKinds.no_longer_used",
  compromised: "screens.me.machines.removalKinds.compromised",
};

// 書き込みの結果の文言と、結果の分からない件が残ったときの「確かめ直す」「新しく送る」
function MachineWriteNotes({ action, online, onAnew }: { action: SettingsAction; online: boolean; onAnew: () => void }) {
  const { t } = useI18n();
  return (
    <>
      <ActionNotes action={action} online={online} />
      {action.left === null ? null : (
        <p>
          <Button needsConnection={!online} disabled={action.busy} onClick={onAnew}>
            {t("write.resume.anew")}
          </Button>
        </p>
      )}
    </>
  );
}

// 新しいキーで送る前の確認。照合できない間の印で止めた押下と、残った件があるときの「新しく送る」
function MachineWriteDialogs({ action, anew, onAnew, onClose }: { action: SettingsAction; anew: boolean; onAnew: () => void; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <>
      <BlindDialog action={action} />
      <ConfirmDialog
        open={anew}
        title={t("write.resume.title")}
        body={t("write.resume.body")}
        confirmLabel={t("write.resume.anew")}
        onConfirm={() => {
          onClose();
          onAnew();
        }}
        onClose={onClose}
      />
    </>
  );
}

// 一覧はつながっているときだけ読む（R14 のオフラインは自分の設定だけ）。登録の後に状態が変わるので、間隔ごとに読み直す
function LocalMachinesSettings({ client, io, frame }: Pick<MeProps, "client" | "io" | "frame">) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R14", Machines> => ({
      reads: [
        { op: "machines.list", item: {}, pages: "all" },
        { op: "local_sessions.list", item: {}, pages: "all" },
        { op: "machine_downloads.list", item: {}, pages: "all" },
      ],
      offline: "unreadable",
      returnTo: "/me",
      select: (parts) => ({
        machines: rowsOf<Machine>(parts["machines.list"]),
        sessions: rowsOf<LocalSessionRow>(parts["local_sessions.list"]),
        downloads: rowsOf<Download>(parts["machine_downloads.list"]),
      }),
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const action = useSettingsAction(client, io, { returnTo: "/me", failed: "screens.me.failed", reload: read.reload });
  const online = io.online();
  // setup はコマンド 1 つの登録、register は前の手順（init・register・install）の登録
  const [dialog, setDialog] = useState<"setup" | "register" | "update" | null>(null);
  const [removing, setRemoving] = useState<Machine | null>(null);
  const [kind, setKind] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  // 最後に押した登録解除。残った件があるときの「新しく送る」は、この押下の値を送る
  const [pressed, setPressed] = useState<{ machineId: string; values: Record<string, unknown> } | null>(null);
  const [anew, setAnew] = useState(false);
  const value = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  useForgetRemovedMachines(io.device, value);

  const close = () => {
    setRemoving(null);
    setKind("");
    setReason("");
    setErrors({});
  };
  const remove = () => {
    if (removing === null) return;
    const values = { ...(kind === "" ? {} : { removal_kind: kind }), ...(reason === "" ? {} : { reason }) };
    const invalid = fieldErrorsOf(checkFields("machines.delete", values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    const machineId = removing.machine_id;
    close();
    setPressed({ machineId, values });
    action.run("machines.delete", values, { ids: { machine_id: machineId } }, "screens.me.machines.removed");
  };
  const removeAnew = () => {
    if (pressed !== null) action.runAnew("machines.delete", pressed.values, { ids: { machine_id: pressed.machineId } }, "screens.me.machines.removed");
  };

  let list;
  if (read.kind === "loading") list = <p className="nd-note">{t("common.loading")}</p>;
  else if (read.kind === "offline") list = <p className="nd-note">{t("state.offlineNotCached")}</p>;
  else if (value === null) {
    list = (
      <div role="alert">
        <p>{t(reasonKey("unavailable"))}</p>
        <Button onClick={read.reload}>{t("common.retry")}</Button>
      </div>
    );
  } else if (value.machines.length === 0) list = <p className="nd-note">{t("screens.me.machines.empty")}</p>;
  else {
    list = (
      <ul className="nd-queue">
        {value.machines.map((m) => (
          <MachineItem
            key={m.machine_id}
            machine={m}
            places={collectedPlaces(m, value.sessions)}
            online={online}
            busy={action.busy}
            onRemove={() => setRemoving(m)}
            onUpdate={() => setDialog("update")}
          >
            <MachineTeams machine={m} reload={read.reload} {...{ client, io, frame }} />
          </MachineItem>
        ))}
      </ul>
    );
  }

  const section = useHashTarget("machines", read.kind !== "loading");

  return (
    <section ref={section} id="machines" data-part="local-machines">
      <h2>{t("screens.me.machines.title")}</h2>
      <MachineWriteNotes
        action={{ ...action, recheck: () => action.recheckAs("screens.me.machines.removed") }}
        online={online}
        onAnew={() => setAnew(true)}
      />
      <Button needsConnection={!online} disabled={value === null} onClick={() => setDialog("setup")}>
        {t("screens.me.machines.register")}
      </Button>
      {list}
      <p className="nd-note">{t("screens.me.machines.statusHelp")}</p>
      {dialog === "setup" ? (
        <SetupMachineDialog
          client={client}
          io={io}
          onLegacy={() => setDialog("register")}
          onClose={() => {
            setDialog(null);
            read.reload();
          }}
        />
      ) : null}
      {dialog === null || dialog === "setup" || value === null ? null : (
        <RegisterMachineDialog
          client={client}
          io={io}
          downloads={value.downloads}
          update={dialog === "update"}
          onClose={() => {
            setDialog(null);
            read.reload();
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        title={t("screens.me.machines.removeTitle")}
        body={t("screens.me.machines.removeBody", { name: removing?.name ?? "" })}
        confirmLabel={t("screens.me.machines.remove")}
        onConfirm={remove}
        onClose={close}
      >
        <SelectField
          label={t("fields.machines_delete.removal_kind.label")}
          value={kind}
          options={[
            { value: "", label: t("screens.me.machines.removalKinds.unselected") },
            ...(["no_longer_used", "compromised"] as const).map((v) => ({ value: v, label: t(REMOVAL_KEYS[v]) })),
          ]}
          onChange={setKind}
        />
        {errors["removal_kind"] === undefined ? null : (
          <p className="nd-error" role="alert">
            {t(errors["removal_kind"])}
          </p>
        )}
        <ReasonField id="nd-machine-remove-reason" label={t("fields.machines_delete.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
      </ConfirmDialog>
      <MachineWriteDialogs action={action} anew={anew} onAnew={removeAnew} onClose={() => setAnew(false)} />
    </section>
  );
}

type MachineItemProps = {
  machine: Machine;
  places: readonly PlacementData[];
  online: boolean;
  busy: boolean;
  onRemove: () => void;
  onUpdate: () => void;
  children: ReactNode;
};

function MachineItem({ machine, places, online, busy, onRemove, onUpdate, children }: MachineItemProps) {
  const { t } = useI18n();
  return (
    <li className="nd-machine-item" data-machine={machine.machine_id}>
      <p>
        <MachineDot machine={machine} /> <strong>{machine.name}</strong>
      </p>
      <p className="nd-note">
        {machine.last_heartbeat_at === null ? (
          t("local.machines.noHeartbeat")
        ) : (
          <>
            {t("local.session.lastReceived")} <TimeText iso={machine.last_heartbeat_at} mode="relative" />
          </>
        )}
      </p>
      {machine.key_storage === null ? null : <p className="nd-note">{t(KEY_STORAGE_KEYS[machine.key_storage])}</p>}
      {machine.key_storage === "file" ? <p className="nd-note">{t("screens.me.machines.keyInFile")}</p> : null}
      {machine.collector_state === null ? null : <p className="nd-note">{t(COLLECTOR_KEYS[machine.collector_state])}</p>}
      {machine.suspended_reason === null ? null : <p className="nd-note">{t(SUSPENDED_KEYS[machine.suspended_reason])}</p>}
      {machine.state === "suspended" ? <p className="nd-note">{t("screens.me.machines.suspendedHelp")}</p> : null}
      <MachineNotices
        notices={machineNotices(machine)}
        action={(notice) =>
          notice.kind === "outdated" ? (
            <Button needsConnection={!online} onClick={onUpdate}>
              {t("local.notices.updateSteps")}
            </Button>
          ) : null
        }
      />
      {children}
      <LaneRepos lanes={machine.lanes} />
      {places.length === 0 ? null : (
        <>
          <p>{t("screens.me.machines.places")}</p>
          <ul>
            {places.map((place) => (
              <PlaceItem key={place.containerId} place={place} />
            ))}
          </ul>
        </>
      )}
      <Button needsConnection={!online} disabled={busy} onClick={onRemove}>
        {t("screens.me.machines.remove")}
      </Button>
    </li>
  );
}

const TEAMS_UPDATE = "machine_teams.update";

// 使用するチーム。1 つずつ変える。オフにするときは、動いているセッションをどうするかを選ぶまで送らない（初めから選んでおかない）
function MachineTeams({ machine, client, io, frame, reload }: Pick<MeProps, "client" | "io" | "frame"> & { machine: Machine; reload: () => void }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: "/me", failed: "screens.me.failed", reload });
  const online = io.online();
  const [turningOff, setTurningOff] = useState<{ team_id: string; name: string } | null>(null);
  const [use, setUse] = useState("");
  const [error, setError] = useState<MessageKey | undefined>(undefined);
  const teams = frame.teams;
  // 登録待ちと止めたマシンでは、何も始められない
  if (teams === null || teams.length === 0 || (machine.state !== "online" && machine.state !== "offline")) return null;
  const send = (teamId: string, values: { use?: string }) => action.run(TEAMS_UPDATE, values, { ids: { machine_id: machine.machine_id, team_id: teamId } }, "screens.me.machines.teams.saved");
  const close = () => {
    setTurningOff(null);
    setUse("");
    setError(undefined);
  };
  const turnOff = () => {
    if (turningOff === null) return;
    const values = use === "" ? {} : { use };
    const invalid = fieldErrorsOf(checkFields(TEAMS_UPDATE, values));
    setError(invalid?.["use"]);
    if (invalid !== null) return;
    close();
    send(turningOff.team_id, values);
  };
  const projectsOf = (teamId: string) => [...(frame.projectTeams ?? [])].flatMap(([project, team]) => (team === teamId ? [projectNameOf(frame, project)] : []));
  return (
    <div data-part="machine-teams">
      <p>{t("screens.me.machines.teams.title")}</p>
      <p className="nd-note">{t("screens.me.machines.teams.help")}</p>
      <ActionNotes action={action} online={online} />
      <ul>
        {teams.map((team) => (
          <li key={team.team_id}>
            <label>
              <input
                type="checkbox"
                value={team.team_id}
                checked={machine.enabled_team_ids?.includes(team.team_id) ?? true}
                disabled={!online || action.busy}
                onChange={(event) => (event.target.checked ? send(team.team_id, { use: "on" }) : setTurningOff(team))}
              />
              {team.name}
            </label>{" "}
            <span className="nd-note">{projectsOf(team.team_id).join("・")}</span>
          </li>
        ))}
      </ul>
      <p className="nd-note">{t("screens.me.machines.teams.publicHelp")}</p>
      <ConfirmDialog
        open={turningOff !== null}
        title={t("screens.me.machines.teams.offTitle")}
        body={t("screens.me.machines.teams.offBody", { team: turningOff?.name ?? "", machine: machine.name })}
        confirmLabel={t("screens.me.machines.teams.off")}
        onConfirm={turnOff}
        onClose={close}
      >
        <SelectField
          label={t("fields.machine_teams_update.use.label")}
          value={use}
          options={[
            { value: "", label: t("screens.me.machines.removalKinds.unselected") },
            { value: "off_keep", label: t("screens.me.machines.teams.offKeep") },
            { value: "off_stop", label: t("screens.me.machines.teams.offStop") },
          ]}
          onChange={setUse}
        />
        {error === undefined ? null : (
          <p className="nd-error" role="alert">
            {t(error)}
          </p>
        )}
      </ConfirmDialog>
      <BlindDialog action={action} />
    </div>
  );
}

// 持ち主が install --lane-repo で許したリポジトリ
function LaneRepos({ lanes }: { lanes: Machine["lanes"] }) {
  const { t } = useI18n();
  // 反映の途中で、前の版の API の応答に項目が無いときも出さない
  if (!lanes || lanes.repos.length === 0) return null;
  return (
    <div data-part="lane-repos">
      <p>{t("screens.me.machines.laneRepos")}</p>
      <ul>
        {lanes.repos.map(({ repo, concurrency }) => (
          <li key={repo}>
            {repo} <span className="nd-note">{concurrency === null ? t("screens.me.machines.laneConcurrencyUnset") : t("screens.me.machines.laneConcurrency", { count: concurrency })}</span>
          </li>
        ))}
      </ul>
      <p className="nd-note">{t("screens.me.machines.maxLanes", { count: lanes.max_lanes })}</p>
    </div>
  );
}

function PlaceItem({ place }: { place: PlacementData }) {
  const { t } = useI18n();
  const label = placementLabel(place.kind === "host" ? { kind: "host" } : { kind: "container", id: place.containerId, name: place.name });
  return (
    <li data-place={place.containerId}>
      <span>{label.text ?? t("local.session.placeHost")}</span>
      {place.kind === "host" ? null : <code>{place.containerId}</code>}
      {place.stopped ? <StatusBadge tone="stopped" labelKey="local.session.stopped" /> : null}
      {place.lastReceivedAt === null ? null : (
        <span className="nd-note">
          {t("local.session.lastReceived")} <TimeText iso={place.lastReceivedAt} mode="relative" />
        </span>
      )}
    </li>
  );
}

// 登録の手順で打つコマンド。開発コンテナの分は contracts の data から読む（docs/operations/nd-runtime-setup.md の 2 との一致は contracts のテストが見る）
const VERIFY_COMMANDS = [
  { os: "screens.me.register.verifyMac", command: "shasum -a 256 nd-runtime.mjs" },
  { os: "screens.me.register.verifyLinux", command: "sha256sum nd-runtime.mjs" },
] as const;
const INIT_COMMAND = "node nd-runtime.mjs init";
const INSTALL_COMMAND = "node nd-runtime.mjs install";
const HOOK_COMMAND = "node nd-runtime.mjs hook-install";
const CONTAINER_HOOK_COMMANDS = `docker cp nd-runtime.mjs dev:/tmp/nd-runtime.mjs
docker exec --user vscode dev node /tmp/nd-runtime.mjs hook-install`;

/** 発行の結果。token は閉じるまでこのダイアログの状態だけが持つ */
type Registered = { token: string | null; command: string };

type RegisterProps = {
  client: RouteClient<"R14">;
  io: ScreenIo;
  downloads: readonly Download[];
  // 更新の手順として開いた（手順 (1) と install だけを出す）
  update: boolean;
  onClose: () => void;
};

// 登録の 3 ステップ。(1) 配布物と照合 (2) init とフィンガープリント (3) token と register・install と起動の仕方。
// ダイアログを閉じると部品ごと消えるので、token はどこにも残らない
function RegisterMachineDialog({ client, io, downloads, update, onClose }: RegisterProps) {
  const { t } = useI18n();
  // 一覧は閉じるときに呼び出し元が読み直す
  const action = useSettingsAction(client, io, { returnTo: "/me", failed: "screens.me.failed", reload: () => {} });
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [step, setStep] = useState<1 | 2>(1);
  const [fingerprint, setFingerprint] = useState("");
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [anew, setAnew] = useState(false);
  const [registered, setRegistered] = useState<Registered | null>(null);
  const download = downloads[0];
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }, []);

  // 送り直しの成功は token を null で返す。登録を解除してからやり直す案内を出す
  const onIssued = (item: Record<string, unknown>) =>
    setRegistered({ token: typeof item["token"] === "string" ? item["token"] : null, command: String(item["register_command"] ?? "") });
  const issue = (send: SettingsAction["run"]) => {
    const values = { fingerprint: fingerprint.trim(), name: name.trim() };
    const invalid = fieldErrorsOf(checkFields("machines.create", values));
    setErrors(invalid ?? {});
    if (invalid === null) send("machines.create", values, { ids: {} }, "result.confirmed", onIssued);
  };

  const stepNumber = registered === null ? step : 3;
  let body: ReactNode;
  let next: ReactNode = null;
  if (download === undefined) body = <p role="alert">{t("screens.me.register.notReady")}</p>;
  else if (registered !== null) body = <RegisterResult registered={registered} />;
  else if (step === 1) {
    body = (
      <>
        <p>{t("screens.me.register.download")}</p>
        <p>
          <a className="nd-link-block" href={download.url} download>
            {download.url}
          </a>
        </p>
        <p>
          SHA-256: <code>{download.sha256}</code>
        </p>
        {VERIFY_COMMANDS.map((v) => (
          <Command key={v.os} label={t(v.os)} text={v.command} />
        ))}
        {update ? <Command label={t("screens.me.register.update")} text={INSTALL_COMMAND} /> : null}
      </>
    );
    if (!update) {
      next = (
        <Button variant="primary" onClick={() => setStep(2)}>
          {t("screens.me.register.next")}
        </Button>
      );
    }
  } else {
    body = (
      <>
        <Command label={t("screens.me.register.init")} text={INIT_COMMAND} />
        <TextField label={t("fields.machines_create.fingerprint.label")} value={fingerprint} onChange={setFingerprint} errorKey={errors["fingerprint"]} />
        <TextField label={t("fields.machines_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
        <MachineWriteNotes
          action={{ ...action, recheck: () => action.recheckAs("result.confirmed", onIssued) }}
          online={io.online()}
          onAnew={() => setAnew(true)}
        />
      </>
    );
    // 結果の分からない件が残っている間は、「確かめ直す」を主の操作にする
    if (action.left === null) {
      next = (
        <Button variant="primary" needsConnection={!io.online()} disabled={action.busy} onClick={() => issue(action.run)}>
          {t("screens.me.register.issue")}
        </Button>
      );
    }
  }

  return (
    <>
      <dialog ref={ref} className="nd-dialog" role="dialog" aria-modal="true" aria-labelledby={heading} onCancel={onClose}>
        <h2 id={heading}>{t(update ? "screens.me.register.updateTitle" : "screens.me.register.title")}</h2>
        {download === undefined ? (
          body
        ) : (
          <div data-step={stepNumber}>
            {update ? null : <p className="nd-note">{t("screens.me.register.step", { step: stepNumber })}</p>}
            {body}
          </div>
        )}
        <div className="nd-dialog-actions">
          <Button onClick={onClose}>{t("common.close")}</Button>
          {next}
        </div>
      </dialog>
      <MachineWriteDialogs action={action} anew={anew} onAnew={() => issue(action.runAnew)} onClose={() => setAnew(false)} />
    </>
  );
}

function RegisterResult({ registered }: { registered: Registered }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const { token, command } = registered;
  if (token === null) return <p role="alert">{t("screens.me.register.tokenLost")}</p>;
  const copy = () =>
    void navigator.clipboard?.writeText(token).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  return (
    <>
      <p>{t("screens.me.register.token")}</p>
      <p>
        <code data-part="token">{token}</code>
      </p>
      <Button onClick={copy}>{t("screens.me.delegations.copy")}</Button>
      {copied ? (
        <p className="nd-note" role="status">
          {t("screens.me.delegations.copied")}
        </p>
      ) : null}
      <Command label={t("screens.me.register.register")} text={command} />
      <Command label={t("screens.me.register.install")} text={INSTALL_COMMAND} />
      <Command label={t("screens.me.register.hook")} text={HOOK_COMMAND} />
      <Command label={t("screens.me.register.noRelay")} text={t("screens.me.register.noRelayCommand")} />
      <p className="nd-note">{t("screens.me.machines.statusHelp")}</p>
      <h3>{t("screens.me.register.containerTitle")}</h3>
      <Command label={t("screens.me.register.collector")} text={collectorRun} />
      <Command label={t("screens.me.register.collectorCompose")} text={collectorCompose} />
      <Command label={t("screens.me.register.devcontainer")} text={devcontainerJson} />
      <Command label={t("screens.me.register.devCompose")} text={devCompose} />
      <Command label={t("screens.me.register.script")} text={setupScript} />
      <Command label={t("screens.me.register.logsScript")} text={logsScript} />
      <p>{t("screens.me.register.stopFirst")}</p>
      <p>{t("screens.me.register.devcontainerSetup")}</p>
      <Command label={t("screens.me.register.devcontainerSave")} text={devcontainerSave} />
      <Command label={t("screens.me.register.devcontainerRestore")} text={devcontainerRestore} />
      <Command label={t("screens.me.register.devComposeSetup")} text={devComposeSetup} />
      <p>{t("screens.me.register.backupHelp")}</p>
      <Command label={t("screens.me.register.containerHook")} text={CONTAINER_HOOK_COMMANDS} />
    </>
  );
}
