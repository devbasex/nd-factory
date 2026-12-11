import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import type { ListRow, RouteScreenProps } from "../app/operations.ts";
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
import { projectNameOf } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog } from "./shared/settings-parts.tsx";
import { useWriter } from "./shared/use-writer.ts";
import type { SubmitContext, WriteOutcome } from "./shared/write.ts";

// R14 自分の設定。利用者の表示・呼び名と言語と時刻帯・サインインの手段・委任（screens.md の「設定の各画面」の R14 の行）。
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

// 期限の選択肢（1 時間〜30 日。既定は 7 日。docs/design/api.md の「委任」）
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

export function MeScreen({ client, io, frame, self, idps, unlinkCurrent, linkLogin, onSettings, ownStorage = false }: MeProps) {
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

  const settings = { client, io, frame, returnTo, idps, unlinkCurrent, linkLogin, onSettings, ownStorage, reload: user.reload };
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

type SettingsProps = Pick<MeProps, "client" | "io" | "frame" | "idps" | "unlinkCurrent" | "linkLogin" | "onSettings"> & {
  ownStorage: boolean;
  row: SelfRow;
  returnTo: string;
  reload: () => void;
};

function Settings({ row, client, io, frame, returnTo, idps, unlinkCurrent, linkLogin, onSettings, ownStorage, reload }: SettingsProps) {
  return (
    <>
      <Profile {...{ row, client, io, returnTo, onSettings, reload }} />
      <Logins logins={row.logins} {...{ client, io, returnTo, idps, unlinkCurrent, linkLogin, ownStorage, reload }} />
      <Delegations {...{ client, io, frame, returnTo }} />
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
  const writer = useWriter(client, io, { returnTo });
  const online = io.online();
  const [removing, setRemoving] = useState<Login | null>(null);
  const [note, setNote] = useState<MessageKey | null>(null);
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
    if (outcome.kind === "rejected" && outcome.reason === "login_delete_in_progress") setBlocked({ idp: login.idp, before: logins });
    else setNote(outcome.kind === "confirmed" ? "screens.me.logins.removed" : noteOf(outcome));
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
    <section data-part="logins">
      <h2>{t("screens.me.logins.title")}</h2>
      {note === null ? null : (
        <p className="nd-note" role="status">
          {t(note)}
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
        <LinkSection idps={idps.filter((idp) => !linked.has(idp))} linkLogin={linkLogin} online={online} stored={stored} onLinked={reload} />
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

type LinkProps = { idps: readonly Idp[]; linkLogin: LinkLogin; online: boolean; stored: boolean; onLinked: () => void };

// つなぐ流れ。戻った後に画面を読み込み直しても、入口が返す段から確認のダイアログを出し直す
function LinkSection({ idps, linkLogin, online, stored, onLinked }: LinkProps) {
  const { t } = useI18n();
  const [flow, setFlow] = useState<LinkFlow | null>(null);
  const [note, setNote] = useState<MessageKey | null>(null);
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
    [onLinked],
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
  }, [linkLogin, settle]);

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
  const ready = flow?.stage === "confirm_ready" ? flow : null;
  // 表示の名前が空なら、利用者がアカウントを見分けられないので確定の操作を出さない
  const confirmable = ready !== null && ready.accountLabel !== "";

  return (
    <div data-part="link">
      {note === null ? null : (
        <p className="nd-note" role="status" data-part="link-note">
          {t(note)}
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
    <section data-part="delegations">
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

type IssueValues = { client_name: string; kind: (typeof KINDS)[number]; project_ids: string[]; expires_at: string };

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
    const values = { client_name: name, kind, project_ids: [...chosen], expires_at: new Date(now + ms).toISOString() };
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
