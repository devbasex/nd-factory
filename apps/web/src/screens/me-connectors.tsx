import { type Connector, CONNECTORS } from "@nd-factory/contracts/connectors";
import { useEffect, useId, useRef, useState } from "react";
import { askCookies, type CookiesRefusal } from "../app/browser-extension.ts";
import { type ConnectorReturn, saveConnectorFlow, takeConnectorReturn } from "../app/connector-flow.ts";
import type { ListRow, OneItem, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import type { GroupScope } from "./shared/account-groups.ts";
import { ProjectChoice, projectChange, type UseSpot } from "./me-plugin-more.tsx";
import { type Change, type InstantSave, SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { isReadFailed, type ReadSpec, rowsOf, type ScreenReadView, useScreenRead, valueOf } from "./shared/read.ts";
import { type SettingsAction, usePressed, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// 「プラグイン」のページのコネクタ（docs/nd-factory/connector-connections.md の「ページ」）。つないだ種類の行と、追加のページの「つなぐ」、相手の許可のページからの戻りを受け持つ。
// フィーチャートグル connectors と種類のトグルの両方が On の種類だけを渡す。1 つも無ければ、読みも出しもしない

export type Connection = ListRow<"connections.list">;

const RETURN_TO = "/me";
const CONNECTIONS: ReadSpec<"R14", Connection[]> = {
  reads: [{ op: "connections.list", item: {}, pages: "all" }],
  snapshot: { kind: "connections", targetId: "self" },
  offline: "readable",
  returnTo: RETURN_TO,
  select: (parts) => rowsOf<Connection>(parts["connections.list"]),
};

// 共通の文では、つなぐ操作で何が起きたかが伝わらない理由
const REFUSED: Readonly<Partial<Record<string, MessageKey>>> = {
  feature_disabled: "screens.connectors.refused.disabled",
};
const rejectedKey = (_status: number, reason: string): MessageKey => REFUSED[reason] ?? reasonKey(reason);

/** 取り消しが相手へ届かなかったときに出す、相手のページで取り消す手順。種類ごとに 1 つ持つ @internal */
export const REVOKE_STEPS: Readonly<Partial<Record<string, MessageKey>>> = { notion: "screens.connectors.revokeSteps.notion", figma: "screens.connectors.revokeSteps.figma", hubspot: "screens.connectors.revokeSteps.hubspot" };

/** 本人の Chrome からログインを受け取れなかったときの文。empty は、サービスの Cookie が 1 つも無い */
const LOGIN_REFUSED: Readonly<Record<CookiesRefusal | "empty", MessageKey>> = {
  missing: "screens.connectors.login.missing",
  outdated: "screens.connectors.login.outdated",
  failed: "screens.connectors.login.failed",
  empty: "screens.connectors.login.empty",
};

/** 本人のチーム。読めていなければ null */
export type ConnectorTeams = readonly { readonly team_id: string; readonly name: string }[] | null;

const typeOf = (connector: string) => CONNECTORS.find(({ id }) => id === connector);
const isLoginType = (connector: string): boolean => typeOf(connector)?.type === "login";

export type Connectors = {
  /** 使える種類 */
  types: readonly Connector[];
  /** 選んでいるアカウントグループの行と「どのグループでも使う」行。読めていなければ null */
  rows: readonly Connection[] | null;
  group: GroupScope | undefined;
  /** チームのアプリでつなぐ種類の、アプリを登録したチームの候補 */
  teams: ConnectorTeams;
  read: ScreenReadView<unknown>;
  save: InstantSave<Connection>;
  action: SettingsAction;
  /** 結果を出す行（接続の ID か種類の ID）。行に出さないものは null */
  at: string | null;
  nameOf: (connector: string) => string;
  /** その種類が、選んでいるアカウントグループにつながっているか */
  isConnected: (connector: string) => boolean;
  toggle: (row: Connection) => void;
  /** 書く範囲を選ぶ */
  chooseAccess: (row: Connection, access: Connection["access"]) => void;
  /** 使うプロジェクトを 1 か所変える */
  use: (row: Connection, spot: UseSpot) => void;
  /** つなぐ。teamId は、チームのアプリでつなぐ種類の、アプリを登録したチーム。相手の許可のページへ移るか、ログインの型なら、この Chrome からログインを受け取る */
  connect: (connector: string, teamId?: string) => void;
  /** row のものをつなぎ直す。connect と同じ道を通る */
  reconnect: (row: Connection) => void;
  disconnect: (row: Connection) => void;
  clear: () => void;
};

export function useConnectors(client: RouteClient<"R14">, io: ScreenIo, types: readonly Connector[], group: GroupScope | undefined, teams: ConnectorTeams, ready: boolean): Connectors {
  const { t, locale } = useI18n();
  const read = useScreenRead(CONNECTIONS, client, io);
  const { reload } = read;
  const online = io.online();
  // つながらないまま開いたら、つながったときに読む
  const isUnreadOffline = online && read.kind === "offline";
  useEffect(() => {
    if (isUnreadOffline) reload();
  }, [isUnreadOffline, reload]);
  const listed = valueOf(read);

  const save = useInstantSave<Connection, "R14">(client, io, {
    returnTo: RETURN_TO,
    read,
    stateOf: (id) => listed?.find(({ connection_id }) => connection_id === id),
    versionOf: ({ version }) => version,
    confirmed: ({ version }, after) => ({ ...after, version: version as number }),
    rejectedKey,
  });
  const sent = useSettingsAction(client, io, { returnTo: RETURN_TO, failed: "screens.connectors.failed", rejectedKey });
  const { run, recheck } = usePressed(sent);
  // 認可コードは秘密の値なので、結果の分からない記録に残らず、書き込みの部品は送り直せない。戻りの分は、ここで覚えた値で送り直す
  const resend = useRef<(() => void) | null>(null);
  // 拡張機能の答えを待つ間も、続けて押させない
  const [asking, setAsking] = useState(false);
  const action: SettingsAction = { ...sent, busy: sent.busy || asking, recheck: () => (resend.current ?? recheck)() };
  const [at, setAt] = useState<string | null>(null);
  const press = (where: string | null, go: () => void) => {
    save.clear();
    resend.current = null;
    setAt(where);
    go();
  };
  const nameOf = (connector: string) => typeOf(connector)?.name[locale] ?? connector;

  type Target = { connection_id: string } | { account_group?: string; team_id?: string };
  const takeLogin = async (connector: string, target: Target) => {
    const params = { name: nameOf(connector) };
    setAsking(true);
    sent.setNote(null);
    const cookies = await askCookies(connector).finally(() => setAsking(false));
    const refusal = typeof cookies === "string" ? cookies : cookies.length === 0 ? "empty" : null;
    if (refusal !== null) return sent.setNote({ key: LOGIN_REFUSED[refusal], alert: true, params });
    const values = { connector, cookies, ...target };
    const done = { key: "screens.connectors.connected", params } as const;
    run("connections.login", values, { ids: {} }, done);
    resend.current = () => sent.runAnew("connections.login", values, { ids: {} }, done);
  };
  const leave = (where: string, connector: string, target: Target) =>
    press(where, () =>
      run("connections.create", { connector, ...target }, { ids: {} }, { key: "screens.connectors.leaving", params: { name: nameOf(connector) } }, (item) => {
        const { state, authorize_url } = item as OneItem<"connections.create">;
        saveConnectorFlow(window.sessionStorage, { connector, state, ...(group === undefined ? {} : { group: group.selected }) });
        window.location.assign(authorize_url);
      }),
    );
  const begin = (where: string, connector: string, target: Target) => (isLoginType(connector) ? press(where, () => void takeLogin(connector, target)) : leave(where, connector, target));
  const connect = (connector: string, teamId?: string) => begin(connector, connector, { ...(group === undefined ? {} : { account_group: group.selected }), ...(teamId === undefined ? {} : { team_id: teamId }) });
  const reconnect = ({ connection_id, connector }: Connection) => begin(connection_id, connector, { connection_id });
  const disconnect = ({ connection_id, connector }: Connection) => {
    const name = nameOf(connector);
    press(connection_id, () =>
      run("connections.delete", undefined, { ids: { connection_id } }, { key: "screens.connectors.disconnected", params: { name } }, (item) => {
        // 行は消えるので、結果は一覧の上に出す
        setAt(null);
        if ((item as OneItem<"connections.delete">).revoked) return;
        const steps = REVOKE_STEPS[connector];
        sent.setNote({ key: "screens.connectors.notRevoked", alert: true, params: { name, steps: steps === undefined ? "" : t(steps) } });
      }),
    );
  };
  const receive = (connector: string | null, returned: ConnectorReturn) => {
    const name = connector === null ? t("screens.plugins.kind.connector") : nameOf(connector);
    if ("failed" in returned) {
      setAt(null);
      sent.setNote({ key: returned.failed === "lost" ? "errors.reason.connection_flow_invalid" : "screens.connectors.refused.byService", alert: true, params: { name } });
      return;
    }
    const done = { key: "screens.connectors.connected", params: { name } } as const;
    press(null, () => run("connections.complete", returned, { ids: {} }, done));
    resend.current = () => sent.runAnew("connections.complete", returned, { ids: {} }, done);
  };
  // 戻りの受け取りは、フロントの送信の口がそろい、つながっている時の 1 度だけ（渡すと消える）
  const canReceive = ready && online;
  useEffect(() => {
    const back = canReceive ? takeConnectorReturn(window.sessionStorage) : null;
    if (back !== null) receive(back.connector, back.returned);
  }, [canReceive]);

  const change = (one: Change<Connection>) => {
    sent.setNote(null);
    save.press(one);
  };
  const isOn = ({ connector }: Connection) => types.some(({ id }) => id === connector);
  const isHere = ({ account_group }: Connection) => group === undefined || account_group === group.selected;
  const rows = listed?.filter((row) => isOn(row) && (isHere(row) || row.account_group === "any")).map((row) => save.shown(row.connection_id) ?? row) ?? null;
  return {
    types,
    rows,
    group,
    teams,
    read,
    save,
    action,
    at,
    nameOf,
    isConnected: (connector) => rows?.some((row) => row.connector === connector && isHere(row)) === true,
    toggle: (row) => {
      const { connection_id, connector, enabled } = row;
      const params = { name: nameOf(connector) };
      change({
        target: connection_id,
        part: "enabled",
        next: (now) => ({ ...now, enabled: !enabled }),
        call: (after, base) => ({ op: "connections.update", values: { enabled: after.enabled }, ids: { connection_id }, check: { version: base.version } }),
        landed: (now, after) => now.enabled === after.enabled,
        done: { key: enabled ? "screens.plugins.turnedOff" : "screens.plugins.turnedOn", params },
        undo: { done: { key: "screens.plugins.undone", params } },
      });
    },
    chooseAccess: ({ connection_id, connector }, access) => {
      const params = { name: nameOf(connector) };
      change({
        target: connection_id,
        part: "access",
        next: (now) => ({ ...now, access }),
        call: (after, base) => ({ op: "connections.update", values: { access: after.access }, ids: { connection_id }, check: { version: base.version } }),
        landed: (now, after) => now.access === after.access,
        done: { key: access === "write" ? "screens.connectors.scope.toWrite" : "screens.connectors.scope.toRead", params },
        undo: { done: { key: "screens.plugins.undone", params } },
      });
    },
    use: (row, spot) => {
      const { connection_id, connector } = row;
      change(projectChange(row, spot, { target: connection_id, name: nameOf(connector), send: (values, version) => ({ op: "connections.update", values, ids: { connection_id }, check: { version } }) }));
    },
    connect,
    reconnect,
    disconnect,
    clear: () => {
      save.clear();
      sent.setNote(null);
    },
  };
}

/** つなぐ・つなぎ直す・切断の結果と、送ってよいかを聞くダイアログ。ページに 1 つだけ出す */
export function ConnectorNotes({ connectors: { action }, online }: { connectors: Connectors; online: boolean }) {
  return (
    <>
      <AskDialog action={action} />
      <ConnectorResult {...{ action, online }} />
    </>
  );
}

/** コネクタの操作の結果。押した所が消えたら、ここへフォーカスを移す */
export function ConnectorResult({ action, online }: { action: SettingsAction; online: boolean }) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const { note, busy } = action;
  useEffect(() => {
    if (note !== null && document.activeElement === document.body) box.current?.focus();
  }, [note]);
  return note === null && !busy ? null : (
    <div ref={box} tabIndex={-1} className="nd-save-result" data-part="connector-note">
      {busy && note === null ? <p role="status">{t("screens.plugins.working")}</p> : null}
      <ActionNotes action={action} online={online} />
    </div>
  );
}

/** コネクタを読めないときの、読み直し */
export function ConnectorsUnread({ connectors: { read }, online }: { connectors: Pick<Connectors, "read">; online: boolean }) {
  const { t } = useI18n();
  if (!online || !isReadFailed(read, online)) return null;
  return (
    <div role="alert" data-part="connectors-unread">
      <p>{t("screens.connectors.unread")}</p>
      <Button onClick={read.reload}>{t("screens.plugins.readAgain")}</Button>
    </div>
  );
}

const STATES: Readonly<Record<"off" | Connection["state"], StatusBadgeProps>> = {
  off: { tone: "neutral", labelKey: "screens.connectors.states.off" },
  connected: { tone: "done", labelKey: "screens.connectors.states.connected" },
  reauth_required: { tone: "failed", labelKey: "screens.connectors.states.reauth" },
};

/** つないだコネクタの 1 行 */
export function ConnectorItem({ row, connectors, projects, online }: { row: Connection; connectors: Connectors; projects: ReadonlyMap<string, string> | null; online: boolean }) {
  const { t } = useI18n();
  const { save, action, at } = connectors;
  const { connection_id: id, connector, state, enabled, stopped_teams } = row;
  const name = connectors.nameOf(connector);
  const [open, setOpen] = useState(false);
  const more = useId();
  const needsLogin = state === "reauth_required";
  const isBusy = action.busy || ["enabled", "access", "projects"].some((part) => save.saving(id, part));
  const isLogin = isLoginType(connector);
  const reconnect = (primary: boolean) => (
    <Button {...(primary ? { variant: "primary" as const } : {})} aria-label={t(isLogin ? "screens.connectors.login.againOf" : "screens.connectors.reconnectOf", { name })} needsConnection={!online} busy={isBusy} onClick={() => connectors.reconnect(row)}>
      {t(isLogin ? "screens.connectors.login.again" : "screens.connectors.reconnect")}
    </Button>
  );
  return (
    <li data-connector={connector} data-save-part="enabled">
      <div className="nd-plugin-row">
        <div>
          <strong>{name}</strong> <span className="nd-badge">{t("screens.plugins.kind.connector")}</span> <StatusBadge {...STATES[state]} />
          {stopped_teams.length === 0 ? null : (
            <>
              {" "}
              <StatusBadge tone="stopped" labelKey="screens.connectors.states.stopped" />
            </>
          )}
          {row.account_group === "any" ? <span className="nd-badge">{t("screens.accountGroups.any")}</span> : null}
          <p className="nd-note">
            {t("screens.plugins.add.byService")} ・ {t(`screens.connectors.access.${row.access}`)}
          </p>
        </div>
        {/* ログインが切れている間は、使うかの切り替えより、つなぎ直すのを前に出す */}
        {needsLogin ? reconnect(true) : <input type="checkbox" role="switch" checked={enabled} disabled={!online || action.busy} aria-label={t("screens.plugins.use", { name })} onChange={() => connectors.toggle(row)} />}
        <Button aria-label={t("screens.plugins.more", { name })} aria-expanded={open} aria-controls={open ? more : undefined} onClick={() => setOpen(!open)}>
          ⋯
        </Button>
      </div>
      {needsLogin ? <p data-part="reauth">{isLogin ? t("screens.connectors.login.reauth", { name }) : t("screens.connectors.reauth")}</p> : null}
      {stopped_teams.length === 0 ? null : <p data-part="stopped">{t("screens.connectors.stopped", { teams: stopped_teams.map((team) => team.name).join(", ") })}</p>}
      <SaveResult save={save} target={id} part="enabled" online={online} />
      {at === id ? <ConnectorNotes {...{ connectors, online }} /> : null}
      {open ? (
        <div id={more} className="nd-plugin-more" data-part="more">
          {/* 書く道具の無い種類では、書く範囲を選ばせない */}
          {typeOf(connector)?.tools.some(({ access }) => access === "write") !== true ? null : (
            <div data-save-part="access">
              <fieldset className="nd-field nd-plugin-projects" data-part="access">
                <legend>{t("screens.connectors.scope.title")}</legend>
                {(["read", "write"] as const).map((access) => (
                  <label key={access}>
                    <input type="radio" name={`${more}-access`} checked={row.access === access} disabled={!online || action.busy} onChange={() => connectors.chooseAccess(row, access)} />
                    {t(`screens.connectors.scope.${access}`)}
                  </label>
                ))}
              </fieldset>
              <SaveResult save={save} target={id} part="access" online={online} />
            </div>
          )}
          <ProjectChoice row={row} target={id} isConnector {...{ projects, online, save }} busy={action.busy} onChange={(spot) => connectors.use(row, spot)} />
          <div className="nd-plugin-kinds">
            {needsLogin ? null : reconnect(false)}
            <Button aria-label={t("screens.connectors.disconnectOf", { name })} needsConnection={!online} busy={isBusy} onClick={() => connectors.disconnect(row)}>
              {t("screens.connectors.disconnect")}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** チームのオーナーのアプリの登録が要る種類か */
export const needsTeamApp = (type: Connector): boolean => type.type === "oauth" && type.app === "team";

/** 追加のページの、種類の 1 行 */
export function ConnectorOffer({ type, connectors, online }: { type: Connector; connectors: Connectors; online: boolean }) {
  const { t, locale } = useI18n();
  const { id, use } = type;
  const name = connectors.nameOf(id);
  const isConnected = connectors.isConnected(id);
  const teams = needsTeamApp(type) ? connectors.teams : undefined;
  const [chosen, setChosen] = useState<string | null>(null);
  const teamId = teams?.find(({ team_id }) => team_id === chosen)?.team_id ?? teams?.[0]?.team_id;
  // つないだものを読めるまでは、つないであるかが分からないので、つなぐ操作を出さない
  const canOffer = connectors.rows !== null && !isConnected;
  return (
    <li data-offer={id}>
      <div className="nd-plugin-offer">
        <div>
          <strong>{name}</strong> <span className="nd-badge">{t("screens.plugins.kind.connector")}</span> {connectors.rows === null ? null : <StatusBadge {...STATES[isConnected ? "connected" : "off"]} />}
          <p data-part="description">{use[locale]}</p>
          <p className="nd-note" data-part="from">
            {t("screens.plugins.add.byService")}
          </p>
          {canOffer && type.type === "login" ? (
            <p className="nd-note" data-part="login">
              {t("screens.connectors.login.before", { name, host: new URL(type.origin).hostname })}
            </p>
          ) : null}
          {canOffer && teams?.length === 0 ? <p className="nd-note">{t("screens.connectors.noTeam")}</p> : null}
          {canOffer && teams != null && teams.length > 1 ? <SelectField label={t("screens.connectors.connectTeam")} value={teamId ?? ""} options={teams.map(({ team_id, name: label }) => ({ value: team_id, label }))} onChange={setChosen} /> : null}
        </div>
        {!canOffer || (needsTeamApp(type) && teamId === undefined) ? null : (
          <Button variant="primary" aria-label={t("screens.connectors.connectOf", { name })} needsConnection={!online} busy={connectors.action.busy} onClick={() => connectors.connect(id, teamId)}>
            {t("screens.connectors.connect")}
          </Button>
        )}
      </div>
      {connectors.at === id ? <ConnectorNotes {...{ connectors, online }} /> : null}
    </li>
  );
}
