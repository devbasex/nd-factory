import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { sealCode } from "@nd-factory/core/sealed-code";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatDateTime, formatShortDateTime } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { CopyResult, useCopy } from "../ui/copy-button.tsx";
import { useExternalLink } from "../ui/external-link.ts";
import { openExternal } from "../ui/external-link-dialog.tsx";
import { Menu, MenuGroup, type MenuIcon, MenuItem } from "../ui/menu.tsx";
import { StatusBadge, type Tone } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import { isNdfAuthSite } from "./me-ndf-auth-sites.ts";
import type { ItemState } from "./settings/settings-frame.tsx";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { usePollWhile, useTicker } from "./shared/poll.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// R19 の「NDF の認証」の項目（#626。machine-auth.md の「フロントからの認証」）。マシンが知らせた状態と使用率を出し、その場でログインをやり直し、認証を 1 つずつ外す。
// 認証コードは、マシンが出した公開鍵でこのブラウザーの中で暗号化してから送り、平文はこの部品の入力欄の外へ出さない（送ったら消す）。
// 認証はどれも同じ形の行（状態・名前・補足・操作）で並べ、ログインと外す処理の途中は、その行の下に続けて出す（#712）。
// 進めているログインと、終わったログインの結果の部品は、R14 の続けて許可（me-ndf-auth-setup.tsx）も使う（#895）
// ログインの途中は、マシンが URL とコードを出すまで間隔ごとに読み直す。待っている間は、どの段階でも処理中の印と、今していることの一文を出す（#691）

export type NdfAuths = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "ndf_auths.get" }>>, { ok: true }>["item"];
export type Login = NdfAuths["logins"][number];
type Status = NdfAuths["statuses"][number];
type RelayAccount = NonNullable<Status["account"]>;
export type Kind = Status["kind"];

// 読み直す間隔（ミリ秒）
export const POLL_MS = 2_000;
// マシンからの応答がこの長さ無ければ、応答が無いと出す（ミリ秒）。nd ランタイムは準備の間 20 秒ごとに知らせ直す
const NO_RESPONSE_MS = 60_000;
// 応答の無さを見直す間隔（ミリ秒）
const STAGE_TICK_MS = 5_000;
export const OPEN_STATES: ReadonlySet<Login["state"]> = new Set(["requested", "waiting", "sent", "received"]);
const REQUIRED: readonly Kind[] = ["github", "claude"];
const OPTIONAL: readonly Kind[] = ["codex", "kiro"];

export const KIND_KEYS: Record<Kind, { title: MessageKey; lead: MessageKey }> = {
  github: { title: "settings.machines.auth.kinds.github", lead: "settings.machines.auth.leads.github" },
  claude: { title: "settings.machines.auth.kinds.claude", lead: "settings.machines.auth.leads.claude" },
  codex: { title: "settings.machines.auth.kinds.codex", lead: "settings.machines.auth.leads.codex" },
  kiro: { title: "settings.machines.auth.kinds.kiro", lead: "settings.machines.auth.leads.kiro" },
};
const STATE_KEYS: Record<Status["state"], MessageKey> = { unset: "settings.states.unset", ready: "settings.states.done", relogin: "settings.machines.auth.reloginNeeded" };
const STATE_TONES = { unset: "neutral", ready: "done", relogin: "failed" } as const;
const PROBLEM_KEYS: Record<NonNullable<Login["problem"]>, MessageKey> = {
  expired: "settings.machines.auth.problems.expired",
  cancelled: "settings.machines.auth.problems.cancelled",
  rejected: "settings.machines.auth.problems.rejected",
  account_in_use: "settings.machines.auth.problems.account_in_use",
  cli_missing: "settings.machines.auth.problems.cli_missing",
  cli_failed: "settings.machines.auth.problems.cli_failed",
  image_failed: "settings.machines.auth.problems.image_failed",
  ndf_mismatch: "settings.machines.auth.problems.ndf_mismatch",
};

// ndf relay account list の種類と状態の文言（#1238）
const RELAY_KIND_KEYS: Record<RelayAccount["kind"], MessageKey> = { oauth: "settings.machines.auth.account.kinds.oauth", api_key: "settings.machines.auth.account.kinds.api_key" };
const RELAY_STATE_KEYS: Record<RelayAccount["state"], MessageKey> = {
  usable: "settings.machines.auth.account.states.usable",
  limited: "settings.machines.auth.account.states.limited",
  unknown: "settings.machines.auth.account.states.unknown",
  unreadable: "settings.machines.auth.account.states.unreadable",
  relogin: "settings.machines.auth.account.states.relogin",
  broken: "settings.machines.auth.account.states.broken",
};
// 状態の色の点。使える・上限・分からない・登録し直しが要る、を見分ける（#1319）
const RELAY_STATE_TONES = { usable: "done", limited: "stopped", unknown: "neutral", unreadable: "neutral", relogin: "failed", broken: "failed" } as const satisfies Record<RelayAccount["state"], Tone>;

const REMOVAL_PROBLEM_KEYS: Partial<typeof PROBLEM_KEYS> = { expired: "settings.machines.auth.removalProblems.expired", account_in_use: "settings.machines.auth.removalProblems.account_in_use" };

/**
 * 進めているログインの、フロントに出す段階。connecting マシンがまだ受け取っていない・noResponse マシンから 60 秒応答が無い・image 初回の準備・
 * starting ログインの CLI を起こしている・code コードか URL が出た・checking 許可の後にマシンが確かめている。テストが段階の決め方を照合する @internal
 */
export type LoginStage = "connecting" | "noResponse" | "image" | "starting" | "code" | "checking";

/** @internal */
export function loginStage(login: Pick<Login, "state" | "phase" | "created_at" | "phase_reported_at">, nowMs: number): LoginStage {
  if (login.state === "waiting") return "code";
  if (login.state !== "requested") return "checking";
  const heard = login.phase_reported_at ?? login.created_at;
  if (nowMs - Date.parse(heard) >= NO_RESPONSE_MS) return "noResponse";
  return login.phase ?? "connecting";
}

/** マシンの NDF の認証を読む。マシンがまだ無ければ読まない（null） */
export function useNdfAuths(client: RouteClient<"R19">, io: ScreenIo, machineId: string | null, pollMs = POLL_MS): { value: NdfAuths | null; reload: () => void } {
  const spec = useMemo(
    (): ReadSpec<"R19", NdfAuths | null> => ({
      // マシンが無い間は、フロントの一覧と同じ読み出しで置き換える（中身は使わない）
      reads: machineId === null ? [{ op: "machines.list", item: {}, pages: "all" }] : [{ op: "ndf_auths.get", item: { machine_id: machineId } }],
      offline: "unreadable",
      returnTo: routePath("R19"),
      select: (parts) => (machineId === null ? null : ((parts["ndf_auths.get"] ?? null) as NdfAuths | null)),
    }),
    [machineId],
  );
  const read = useScreenRead(spec, client, io);
  const value = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const { reload } = read;
  // 進めているログインがある間は読み直し、終わったらもう 1 回読んで、完了と同時に届かなかった新しい状態を拾う
  usePollWhile(reload, value?.logins.some((login) => OPEN_STATES.has(login.state)) === true, pollMs, io);
  return { value, reload };
}

const sameAuth = (a: RowKey, b: RowKey): boolean => a.kind === b.kind && a.name === b.name;

/** 「この PC では使わない」にした認証か（#896） */
export const isUnused = (value: NdfAuths, target: RowKey): boolean => value.unused.some((auth) => sameAuth(auth, target));

/** 「この PC では使わない」を選べるか。GitHub と、名前の決まっていない必須の Claude アカウントでは選べない */
export const canStopUsing = ({ kind, name }: RowKey): boolean => kind !== "github" && (kind !== "claude" || name !== null);

/** 「この PC では使わない」の印を付けるか外す */
export const saveUnused = (action: SettingsAction, machineId: string, { kind, name }: RowKey, unused: boolean, onConfirmed?: () => void): void =>
  action.run("ndf_auths.update", { kind, ...(name === null ? {} : { name }), unused }, { ids: { machine_id: machineId } }, unused ? "settings.machines.auth.unusedOn" : "settings.machines.auth.unusedOff", onConfirmed);

const ready = (value: NdfAuths, kind: Kind) => value.statuses.some((s) => s.kind === kind && s.state === "ready");

// 再ログインの要る認証。「この PC では使わない」にしたものは求めない
const expired = (value: NdfAuths): Status | undefined => value.statuses.find((s) => s.state === "relogin" && !isUnused(value, s));

/** 項目の状態。再ログインが要るか、必須の認証が残っていれば要対応 */
export function ndfAuthsState(value: NdfAuths | null): ItemState | null {
  if (value === null) return null;
  if (expired(value) !== undefined) return "action";
  return REQUIRED.every((kind) => ready(value, kind)) ? "done" : "action";
}

/** 項目の行に出す値 */
export function NdfAuthsSummary({ value }: { value: NdfAuths | null }) {
  const { t } = useI18n();
  if (value === null) return null;
  // ダイアログを閉じても準備は続くので、項目の行にも出す
  if (value.logins.some((login) => !login.removal && OPEN_STATES.has(login.state))) return <StatusBadge tone="running" labelKey="settings.machines.auth.preparingValue" />;
  const relogin = expired(value);
  if (relogin !== undefined) return <>{t("settings.machines.auth.reloginValue", { name: relogin.name ?? t(KIND_KEYS[relogin.kind].title) })}</>;
  if (!REQUIRED.every((kind) => ready(value, kind))) return <>{t("settings.machines.auth.requiredLeft")}</>;
  return <>{t("settings.machines.auth.readyValue", { count: value.statuses.filter((s) => s.kind === "claude" && s.state === "ready").length })}</>;
}

type Props = { client: RouteClient<"R19">; io: ScreenIo; machineId: string; value: NdfAuths | null; missing: readonly RowKey[]; reload: () => void };

// 行の見た目をそろえる表の 1 行。kind と name（Claude アカウントだけ）で、どの認証かを決める
export type RowKey = { kind: Kind; name: string | null };

export function NdfAuthsPanel({ client, io, machineId, value, missing, reload }: Props) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  const start = (kind: Kind, account?: string) =>
    action.run("ndf_auth_logins.create", { kind, ...(account === undefined ? {} : { name: account }) }, { ids: { machine_id: machineId } }, "settings.machines.auth.started");
  // ログインし直せば戻せるので、確認を出さずに外す。動いているセッションへの影響は、押す前に行の中で読める（fewer-actions.md の確認の一覧の 7）
  const remove = ({ kind, name }: RowKey) =>
    action.run("ndf_auths.delete", { kind, ...(name === null ? {} : { name }) }, { ids: { machine_id: machineId } }, "settings.machines.auth.removalStarted");
  // ログインのコードを端末に残さないよう、写しに置かない。つながらずに開いたら、その旨を出す
  if (value === null) return <p className="nd-note">{t(online ? "common.loading" : "state.offlineNotCached")}</p>;
  const rowProps = ({ kind, name }: RowKey): RowProps => ({
    kind,
    name,
    status: value.statuses.find((s) => s.kind === kind && s.name === name) ?? null,
    logins: value.logins.filter((login) => login.kind === kind && login.name === name),
    unused: isUnused(value, { kind, name }),
    missing: missing.some((auth) => sameAuth(auth, { kind, name })),
    busy: action.busy,
    online,
    onUnused: (unused: boolean) => saveUnused(action, machineId, { kind, name }, unused),
    onStart: () => start(kind, name ?? undefined),
    onRemove: () => remove({ kind, name }),
    running: value.running_sessions,
    open: { client, io, machineId, returnTo: routePath("R19"), reload },
  });
  const row = (kind: Kind) => <AuthRow key={kind} {...rowProps({ kind, name: null })} />;
  // 登録したアカウント・追加の途中のアカウント・ほかの PC だけにあるアカウント・使わないにしたアカウントを 1 行ずつ並べる
  const accounts = [
    ...new Set([
      ...value.statuses.filter((s) => s.kind === "claude").map((s) => s.name ?? ""),
      ...value.logins.filter((login) => login.kind === "claude" && !login.removal && login.name !== null && OPEN_STATES.has(login.state)).map((login) => login.name ?? ""),
      ...[...missing, ...value.unused].flatMap((auth) => (auth.kind === "claude" && auth.name !== null ? [auth.name] : [])),
    ]),
  ];
  const accountActions = accounts.flatMap((name) => {
    const props = rowProps({ kind: "claude", name });
    return rowActions(props, rowView(props));
  });
  return (
    <div className="nd-machine-item nd-auth-panel" data-part="ndf-auths">
      <p className="nd-note">{t("settings.machines.auth.lead")}</p>
      <ActionNotes action={action} online={online} />
      <h3>{t("settings.machines.auth.required")}</h3>
      <ul className="nd-auth-rows">{row("github")}</ul>
      <div data-part="ndf-auth-claude">
        <h4>{t(KIND_KEYS.claude.title)}</h4>
        <p className="nd-note">{t(KIND_KEYS.claude.lead)}</p>
        <p className="nd-note">{t("settings.machines.auth.twoAccounts")}</p>
        <p className="nd-note">{t("settings.machines.auth.separateLogin")}</p>
        {accounts.length === 0 ? <p className="nd-note">{t("settings.machines.auth.noAccounts")}</p> : null}
        {accounts.length === 0 ? null : (
          <AccountTable statuses={value.statuses}>
            {accounts.map((name) => (
              <AccountRow key={name} {...rowProps({ kind: "claude", name })} name={name} />
            ))}
          </AccountTable>
        )}
        {/* 表の行の「⋯」の「削除」の影響は、どのアカウントでも同じなので、表の下に 1 つだけ書く */}
        <RemovalImpact kind="claude" running={value.running_sessions} actions={accountActions} />
        <ul className="nd-auth-rows">
          <AddAccountRow
            busy={action.busy}
            online={online}
            onAdd={(name) => start("claude", name)}
          />
        </ul>
      </div>
      <h3>{t("settings.machines.auth.optional")}</h3>
      <ul className="nd-auth-rows">{OPTIONAL.map((kind) => row(kind))}</ul>
      <h3>{t("settings.machines.auth.perProject")}</h3>
      <p className="nd-note">{t("settings.machines.auth.perProjectLead")}</p>
      <AskDialog action={action} />
    </div>
  );
}

export const titleOf = (t: ReturnType<typeof useI18n>["t"], { kind, name }: RowKey): string => (name === null ? t(KIND_KEYS[kind].title) : `${t(KIND_KEYS[kind].title)} ${name}`);

type RowProps = RowKey & {
  status: Status | null;
  /** この認証のログイン。新しいものが先 */
  logins: readonly Login[];
  /** 「この PC では使わない」にしたか */
  unused: boolean;
  /** この PC に足りない認証か */
  missing: boolean;
  busy: boolean;
  online: boolean;
  onUnused: (unused: boolean) => void;
  onStart: () => void;
  onRemove: () => void;
  /** この PC で動いているセッションの数。外す前に、行の中に影響を書く */
  running: number;
  open: Omit<OpenLoginProps<"R19">, "login" | "onRetry">;
};

// 行の状態を決める値。進めている処理・最後のログイン・状態・「使わない」の印を出すか・workflow の権限の案内を出すか
function rowView({ status, logins, unused }: Pick<RowProps, "status" | "logins" | "unused">) {
  const working = logins.find((login) => OPEN_STATES.has(login.state)) ?? null;
  const state = status?.state ?? "unset";
  return {
    working,
    last: logins[0] ?? null,
    state,
    // 設定済みの認証には印を出さない。使えているものは足りない認証に入らない
    off: unused && working === null && state !== "ready",
    // 足りなくてもセッションは始められるので、状態は設定済みのまま案内だけを出す（#781）
    workflowMissing: working === null && state === "ready" && status?.workflow_missing === true,
  };
}
type RowView = ReturnType<typeof rowView>;

// 行の状態のラベル。Claude アカウントは、進めている処理と「使わない」の印が無ければ ndf relay account list の状態を出す（#1319）
function RowState({ view, account }: { view: RowView; account?: RelayAccount | undefined }) {
  if (view.off) return <StatusBadge tone="neutral" labelKey="settings.machines.auth.unused" />;
  if (view.working !== null) return <StatusBadge tone="running" labelKey={view.working.removal ? "settings.machines.auth.removingValue" : "settings.machines.auth.preparingValue"} />;
  if (account !== undefined) return <StatusBadge tone={RELAY_STATE_TONES[account.state]} labelKey={RELAY_STATE_KEYS[account.state]} />;
  return <StatusBadge tone={STATE_TONES[view.state]} labelKey={STATE_KEYS[view.state]} />;
}

type RowAction = { key: MessageKey; icon: MenuIcon; onSelect: () => void; primary?: boolean; danger?: boolean };

// 行の操作。行の中ではボタン（RowButtons）、「⋯」の中では項目（RowMenu）で出す。出す操作が無ければ空
function rowActions({ kind, name, status, missing, onUnused, onStart, onRemove }: RowProps, { working, off, state, workflowMissing }: RowView): RowAction[] {
  if (working !== null) return [];
  const main: RowAction[] = off
    ? [{ key: "settings.machines.auth.use", icon: "use", onSelect: () => onUnused(false) }]
    : state === "unset"
      ? [{ key: "settings.machines.auth.set", icon: "login", onSelect: onStart }]
      : status?.account?.kind === "api_key"
        ? []
        : [
            { key: workflowMissing ? "settings.machines.auth.addWorkflow" : "settings.machines.auth.relogin", icon: "login", onSelect: onStart, primary: state === "relogin" || workflowMissing },
            { key: "settings.machines.auth.remove", icon: "trash", onSelect: onRemove, danger: true },
          ];
  return missing && canStopUsing({ kind, name }) ? [...main, { key: "settings.machines.auth.stopUsing", icon: "unuse", onSelect: () => onUnused(true) }] : main;
}

// 「削除」を出す行に、押す前に読める影響を書く。動いているセッションが無ければ何も出さない
function RemovalImpact({ kind, running, actions }: { kind: Kind; running: number; actions: readonly RowAction[] }) {
  const { t } = useI18n();
  if (running === 0 || !actions.some((action) => action.key === "settings.machines.auth.remove")) return null;
  return (
    <p className="nd-note" data-part="ndf-auth-removal-impact">
      {t(kind === "claude" ? "settings.machines.auth.removeRunningClaude" : "settings.machines.auth.removeRunning", { count: running })}
    </p>
  );
}

function RowButtons({ actions, busy, online }: { actions: readonly RowAction[] } & Pick<RowProps, "busy" | "online">) {
  const { t } = useI18n();
  return (
    <div className="nd-auth-actions">
      {actions.map(({ key, onSelect, primary }) => (
        <Button key={key} variant={primary === true ? "primary" : "normal"} needsConnection={!online} disabled={busy} onClick={onSelect}>
          {t(key)}
        </Button>
      ))}
    </div>
  );
}

// 「⋯」の中の項目。削除は、ほかの操作と区切って最後に置く
function RowMenu({ actions, busy, online, close }: { actions: readonly RowAction[]; close: () => void } & Pick<RowProps, "busy" | "online">) {
  const { t } = useI18n();
  const groups = [actions.filter((action) => action.danger !== true), actions.filter((action) => action.danger === true)];
  return groups
    .filter((group) => group.length > 0)
    .map((group) => (
      <MenuGroup key={group[0]?.key}>
        {group.map(({ key, icon, onSelect, danger }) => (
          <MenuItem
            key={key}
            icon={icon}
            danger={danger === true}
            disabled={busy}
            reason={online ? null : t("common.needsConnection")}
            onSelect={() => {
              close();
              onSelect();
            }}
          >
            {t(key)}
          </MenuItem>
        ))}
      </MenuGroup>
    ));
}

// 行の下に続けて出す、進めている処理（#712）
function RowProgress({ view, open, onStart }: { view: RowView; open: RowProps["open"]; onStart: () => void }) {
  const { working } = view;
  if (working === null) return null;
  return working.removal ? <OpenRemoval login={working} /> : <OpenLogin login={working} {...open} onRetry={onStart} />;
}

// 認証 1 つの行。状態・名前・補足・操作を同じ列に置き、進めている処理はその行の下に続けて出す（#712）
function AuthRow(props: RowProps) {
  const { kind, status, open, onStart } = props;
  const { t } = useI18n();
  const view = rowView(props);
  const { working, last, off, state, workflowMissing } = view;
  const actions = rowActions(props, view);
  return (
    <li className="nd-auth-row" data-part={`ndf-auth-${kind}`} data-state={working !== null ? "working" : off ? "unused" : state}>
      <div className="nd-auth-line">
        <span className="nd-auth-state">
          <RowState view={view} />
        </span>
        <strong className="nd-auth-name">{t(KIND_KEYS[kind].title)}</strong>
        <div className="nd-auth-note">
          <p className="nd-note">{t(KIND_KEYS[kind].lead)}</p>
          {kind === "github" ? <p className="nd-note">{t("settings.machines.auth.workflowLead")}</p> : null}
          {workflowMissing ? <p data-part="ndf-auth-workflow-missing">{t("settings.machines.auth.workflowMissing")}</p> : null}
          {status?.usage_percent == null ? null : <p className="nd-note">{t("settings.machines.auth.usage", { percent: status.usage_percent })}</p>}
          {off ? <p className="nd-note">{t("settings.machines.auth.unusedNote")}</p> : null}
          {working === null && !off && last !== null ? <LoginResult login={last} /> : null}
          <RemovalImpact kind={kind} running={props.running} actions={actions} />
        </div>
        <RowButtons actions={actions} busy={props.busy} online={props.online} />
      </div>
      <RowProgress view={view} open={open} onStart={onStart} />
    </li>
  );
}

// Claude アカウントの表の列の数（名前・メール・状態・5 時間・7 日・固定・操作）
const ACCOUNT_COLUMNS = 7;

// Claude アカウントの表（#1319）。1 アカウント 1 行で、列は ndf relay account list の 1 行と同じ順に並べる（#1238）。
// 読んだ時刻はどの行も同じ回に読むので、表の上に 1 つだけ出す。欄が狭いと名前・状態・5 時間・7 日だけを残す（列を隠すのは CSS の container query）
function AccountTable({ statuses, children }: { statuses: readonly Status[]; children: ReactNode }) {
  const { t, locale, timeZone } = useI18n();
  const fetched = statuses.flatMap((s) => (s.account?.fetched_at == null ? [] : [s.account.fetched_at])).sort().at(-1);
  const head = (key: MessageKey, wide = false) => (
    <th scope="col" className={wide ? "nd-account-wide" : undefined}>
      {t(key)}
    </th>
  );
  return (
    <>
      {fetched === undefined ? null : (
        <p className="nd-note" data-part="ndf-auth-fetched-at">
          {t("settings.machines.auth.account.fetchedAt")} {formatDateTime(fetched, { locale, timeZone })}
        </p>
      )}
      <table className="nd-account-table" data-part="ndf-auth-accounts">
        <caption className="nd-visually-hidden">{t("settings.machines.auth.account.title")}</caption>
        <thead>
          <tr>
            {head("settings.machines.auth.account.name")}
            {head("settings.machines.auth.account.email", true)}
            {head("settings.machines.auth.account.state")}
            {head("settings.machines.auth.account.fiveHour")}
            {head("settings.machines.auth.account.sevenDay")}
            {head("settings.machines.auth.account.pinned", true)}
            <th scope="col" className="nd-account-wide">
              <span className="nd-visually-hidden">{t("settings.machines.auth.account.actions")}</span>
            </th>
          </tr>
        </thead>
        {children}
      </table>
    </>
  );
}

// Claude アカウント 1 件の行。操作は「⋯」のメニューに入れる。誤り・ログインの結果・進めている処理は、その行の下に 1 行ずつ続けて出す。
// 欄が狭いときは、名前を押すと、メールと組織と操作がその行の下に開く
function AccountRow(props: RowProps & { name: string }) {
  const { name, status, open, onStart } = props;
  const { t } = useI18n();
  const [more, setMore] = useState(false);
  const view = rowView(props);
  const { working, last, off, state } = view;
  const account = status?.account;
  const none = t("settings.machines.auth.account.none");
  const pinnedLabel = t(account?.pinned === true ? "settings.machines.auth.account.pinnedYes" : "settings.machines.auth.account.pinnedNo");
  const note = off ? <p className="nd-note">{t("settings.machines.auth.unusedNote")}</p> : working === null && last !== null ? <LoginResult login={last} /> : null;
  const below = (part: string, content: ReactNode) => (
    <tr className="nd-account-below" data-part={part}>
      <td colSpan={ACCOUNT_COLUMNS}>{content}</td>
    </tr>
  );
  const actions = rowActions(props, view);
  const { busy, online } = props;
  return (
    <tbody className="nd-account" data-part="ndf-auth-account" data-name={name} data-state={working !== null ? "working" : off ? "unused" : state} data-account-state={account?.state}>
      <tr className="nd-account-line">
        <th scope="row" className="nd-account-name">
          <span className="nd-account-label">{name}</span>
          <button type="button" className="nd-account-open" aria-expanded={more} aria-label={t("settings.machines.auth.account.more", { name })} onClick={() => setMore(!more)}>
            {name}
          </button>
          {account === undefined ? null : <span className="nd-account-kind nd-note">{t(RELAY_KIND_KEYS[account.kind])}</span>}
        </th>
        <td className="nd-account-wide nd-account-email" title={account?.org_name ?? undefined}>
          {account?.email ?? none}
        </td>
        <td className="nd-account-state">
          <RowState view={view} account={account} />
        </td>
        <AccountUsage status={status} />
        <td className="nd-account-wide nd-account-pin">
          {account?.pinned === true ? <span aria-hidden="true">●</span> : null}
          <span className="nd-visually-hidden">{pinnedLabel}</span>
        </td>
        <td className="nd-account-wide">
          {actions.length > 0 ? (
            <Menu label="⋯" name={t("settings.machines.auth.account.menu", { name })} className="nd-account-menu">
              {(close) => <RowMenu actions={actions} busy={busy} online={online} close={close} />}
            </Menu>
          ) : null}
        </td>
      </tr>
      {more
        ? below(
            "ndf-auth-account-more",
            <>
              <AccountDetails account={account} pinnedLabel={pinnedLabel} />
              {actions.length > 0 ? <RowButtons actions={actions} busy={busy} online={online} /> : null}
            </>,
          )
        : null}
      {account?.error == null ? null : below("ndf-auth-account-error", `${t("settings.machines.auth.account.error")}: ${account.error}`)}
      {note === null ? null : below("ndf-auth-account-note", note)}
      {working === null ? null : below("ndf-auth-account-progress", <RowProgress view={view} open={open} onStart={onStart} />)}
    </tbody>
  );
}

// 行の 5 時間と 7 日の欄。ndf relay account list を送らない前の版の nd ランタイムは、5 時間と 7 日のうち高い方の使用率だけを送るので、2 列にまとめる
function AccountUsage({ status }: { status: Status | null }) {
  const { t } = useI18n();
  const account = status?.account;
  if (account === undefined) {
    return <td colSpan={2}>{status?.usage_percent == null ? t("settings.machines.auth.account.none") : t("settings.machines.auth.usage", { percent: status.usage_percent })}</td>;
  }
  return (
    <>
      <td>
        <UsageWindow value={account.five_hour} resetsAt={account.five_hour_resets_at} />
      </td>
      <td>
        <UsageWindow value={account.seven_day} resetsAt={account.seven_day_resets_at} />
      </td>
    </>
  );
}

// 名前を押すと行の下に開く、メールと組織。アカウントを送る版では、種類・5 時間と 7 日・固定も出す
function AccountDetails({ account, pinnedLabel }: { account: RelayAccount | undefined; pinnedLabel: string }) {
  const { t } = useI18n();
  const none = t("settings.machines.auth.account.none");
  return (
    <DetailList
      items={[
        { name: t("settings.machines.auth.account.email"), value: account?.email ?? none },
        { name: t("settings.machines.auth.account.org"), value: account?.org_name ?? none },
        ...(account === undefined
          ? []
          : [
              { name: t("settings.machines.auth.account.kind"), value: t(RELAY_KIND_KEYS[account.kind]) },
              { name: t("settings.machines.auth.account.fiveHour"), value: <UsageWindow value={account.five_hour} resetsAt={account.five_hour_resets_at} /> },
              { name: t("settings.machines.auth.account.sevenDay"), value: <UsageWindow value={account.seven_day} resetsAt={account.seven_day_resets_at} /> },
              { name: t("settings.machines.auth.account.pinned"), value: pinnedLabel },
            ]),
      ]}
    />
  );
}

// Claude アカウントの 5 時間か 7 日の使用率と、戻る時刻。読めなければ「—」
function UsageWindow({ value, resetsAt }: { value: number | null; resetsAt: string | null }) {
  const { t, locale, timeZone, now } = useI18n();
  return (
    <>
      <span>{value === null ? t("settings.machines.auth.account.none") : t("settings.machines.auth.account.used", { percent: value })}</span>
      {resetsAt === null ? null : <span className="nd-account-reset">{t("settings.machines.auth.account.resets", { at: formatShortDateTime(resetsAt, now(), { locale, timeZone }) })}</span>}
    </>
  );
}

// Claude アカウントの並びの最後の行。押すと、その場に名前の入力を開く
function AddAccountRow({ busy, online, onAdd }: { busy: boolean; online: boolean; onAdd: (name: string) => void }) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const opener = useRef<HTMLDivElement>(null);
  // 開いたら名前の欄へ、閉じたら開いたボタンへ、フォーカスを移す
  useEffect(() => {
    if (adding) form.current?.querySelector("input")?.focus();
  }, [adding]);
  const close = () => {
    setAdding(false);
    setName("");
    opener.current?.querySelector("button")?.focus();
  };
  return (
    <li className="nd-auth-row" data-part="ndf-auth-add">
      <div className="nd-auth-line">
        <span className="nd-auth-state" />
        <div className="nd-auth-name" ref={opener}>
          <Button aria-expanded={adding} disabled={adding} onClick={() => setAdding(true)}>
            {t("settings.machines.auth.addAccount")}
          </Button>
        </div>
      </div>
      {adding ? (
        <form
          ref={form}
          className="nd-auth-progress"
          onSubmit={(event) => {
            event.preventDefault();
            if (name === "") return;
            onAdd(name);
            close();
          }}
        >
          <TextField label={t("settings.machines.auth.accountName")} value={name} onChange={setName} />
          <div className="nd-auth-actions">
            <Button type="submit" variant="primary" needsConnection={!online} disabled={busy || name === ""}>
              {t("settings.machines.auth.add")}
            </Button>
            <Button onClick={close}>{t("common.cancel")}</Button>
          </div>
        </form>
      ) : null}
    </li>
  );
}

export function LoginResult({ login }: { login: Login }) {
  const { t } = useI18n();
  if (login.state === "succeeded") {
    // 成功は行の状態のラベルが示すので、見た目には重ねず、読み上げにだけ伝える（#711）
    return login.removal ? (
      <p className="nd-note" role="status">
        {t("settings.machines.auth.removed")}
      </p>
    ) : (
      <p className="nd-visually-hidden" role="status">
        {t("settings.machines.auth.succeeded")}
      </p>
    );
  }
  const problem = login.problem ?? "cli_failed";
  return (
    <p className="nd-note" role="alert">
      {t(login.removal ? (REMOVAL_PROBLEM_KEYS[problem] ?? "settings.machines.auth.removalProblems.failed") : PROBLEM_KEYS[problem])}
    </p>
  );
}

// マシンが進めている、認証を外す指示 1 つ。取り消せない。その認証の行の下に出す
function OpenRemoval({ login }: { login: Login }) {
  const { t } = useI18n();
  return (
    <section className="nd-auth-progress" data-part="ndf-auth-removal" aria-label={titleOf(t, login)}>
      <WorkingNote label={t("settings.machines.auth.removing", { name: titleOf(t, login) })} />
    </section>
  );
}

type OpenLoginProps<R extends "R14" | "R19"> = {
  login: Login;
  client: RouteClient<R>;
  io: ScreenIo;
  machineId: string;
  /** サインインの戻り先 */
  returnTo: string;
  reload: () => void;
  onRetry: () => void;
};

// 進めているログイン 1 つ。その認証の行の下に出す。マシンの用意を待ち、URL とコードを出し、Claude アカウントは認証コードを暗号化して送る
export function OpenLogin<R extends "R14" | "R19">({ login, client, io, machineId, returnTo, reload, onRetry }: OpenLoginProps<R>) {
  const { t, now } = useI18n();
  // 読み直しで値が変わらなくても、応答の無さを見直す
  useTicker(STAGE_TICK_MS, login.state === "requested");
  const stage = loginStage(login, now());
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });
  const online = io.online();
  const [code, setCode] = useState("");
  const [sealing, setSealing] = useState(false);
  const { follow, dialog } = useExternalLink();
  const copied = useCopy(login.user_code ?? "");
  const url = login.url;
  // コードがあれば写してから開く。行き先が決まった許可の URL なら、外のリンクの確認を省く（fewer-actions.md の「判断が分かれるもの」）
  const openSite = (href: string) => {
    if (login.user_code !== null) copied.copy();
    if (isNdfAuthSite(login.kind, href)) openExternal(href);
    else follow(href);
  };
  const ids = { machine_id: machineId, login_id: login.login_id };
  const send = async () => {
    if (login.public_key === null || code.trim() === "") return;
    setSealing(true);
    try {
      const sealed = await sealCode(login.public_key, code.trim());
      setCode("");
      action.run("ndf_auth_logins.code", { sealed }, { ids }, "settings.machines.auth.codeSent");
    } finally {
      setSealing(false);
    }
  };
  const title = titleOf(t, login);
  return (
    <section className="nd-auth-progress" data-part="ndf-auth-login" data-state={login.state} data-stage={stage} aria-label={title}>
      <ActionNotes action={action} online={online} />
      {stage === "connecting" ? <WorkingNote label={t("settings.machines.auth.connecting")} /> : null}
      {stage === "image" ? <WorkingNote label={t("settings.machines.auth.imageBuilding")} steps={login.build_steps} since={login.image_started_at} /> : null}
      {stage === "starting" ? <WorkingNote label={t("settings.machines.auth.starting")} /> : null}
      {stage === "noResponse" ? (
        <div role="alert" data-part="ndf-auth-no-response">
          <p>{t("settings.machines.auth.noResponse")}</p>
          <p className="nd-note">{t("settings.machines.auth.noResponseHelp")}</p>
          <Button
            variant="primary"
            needsConnection={!online}
            disabled={action.busy}
            onClick={() => action.run("ndf_auth_logins.cancel", {}, { ids }, "settings.machines.auth.cancelled", onRetry)}
          >
            {t("settings.machines.auth.retry")}
          </Button>
        </div>
      ) : null}
      {login.state === "waiting" && url !== null ? (
        <>
          {login.user_code === null ? null : (
            <>
              <p>{t("settings.machines.auth.enterCode")}</p>
              <p className="nd-command" data-part="ndf-auth-user-code">
                <code>{login.user_code}</code>
              </p>
            </>
          )}
          <Button variant="primary" onClick={() => openSite(url)}>
            {t(login.user_code === null ? "settings.machines.auth.openSite" : "settings.machines.auth.copyAndOpen")}
          </Button>
          <CopyResult result={copied.result} />
          {login.public_key === null ? (
            <>
              <WorkingNote label={t("settings.machines.auth.waitingApproval", { name: t(KIND_KEYS[login.kind].title) })} />
              <p className="nd-note">{t("settings.machines.auth.waitingDevice")}</p>
            </>
          ) : (
            <>
              <p className="nd-note">{t("settings.machines.auth.pasteLead")}</p>
              <TextField label={t("settings.machines.auth.code")} value={code} onChange={setCode} secret={{ sending: sealing || action.busy }} />
              <p className="nd-note">{t("settings.machines.auth.sealedNote")}</p>
            </>
          )}
        </>
      ) : null}
      {stage === "checking" ? <WorkingNote label={t("settings.machines.auth.checking")} /> : null}
      <div className="nd-auth-actions">
        {login.state === "waiting" && url !== null && login.public_key !== null ? (
          <Button variant="primary" needsConnection={!online} disabled={action.busy || sealing || code.trim() === ""} onClick={() => void send()}>
            {t("settings.machines.auth.sendCode")}
          </Button>
        ) : null}
        <Button needsConnection={!online} disabled={action.busy} onClick={() => action.run("ndf_auth_logins.cancel", {}, { ids }, "settings.machines.auth.cancelled")}>
          {t("common.cancel")}
        </Button>
      </div>
      {dialog}
      <AskDialog action={action} />
    </section>
  );
}
