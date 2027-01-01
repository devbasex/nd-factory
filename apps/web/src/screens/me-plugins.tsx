import { connectorsOn, customConnectorsOn } from "@nd-factory/contracts/connectors";
import { type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { pluginAddPath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConnectorItem, ConnectorNotes, type Connectors, ConnectorsUnread, type ConnectorTeams, type UsableConnectors, useConnectors } from "./me-connectors.tsx";
import { PluginAdd } from "./me-plugin-add.tsx";
import { NewVersion, ProjectChoice, projectChange, type UseSpot } from "./me-plugin-more.tsx";
import { isSkillOnly, PluginContents, refusedKey } from "./me-plugin-offer.tsx";
import { KindSwitch, type PluginKind } from "./me-plugin-search.tsx";
import { type Notice, usePluginRemoval } from "./plugin-removal.ts";
import { type ItemView, useOpenItem } from "./settings/settings-frame.tsx";
import type { GroupScope } from "./shared/account-groups.ts";
import { DifferenceGuide } from "./shared/difference-guide.tsx";
import { type Change, type InstantSave, SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { isReadFailed, type ReadSpec, rowsOf, type ScreenReadView, useScreenRead, valueOf } from "./shared/read.ts";
import { RemainingNote } from "./shared/truncated-note.tsx";

// R14 の「プラグイン」（docs/nd-factory/plugins.md の「「プラグイン」のページ」）。アカウントに入れたプラグインと Skill・つないだコネクタの一覧・有効と無効・使うプロジェクト・更新・削除。?add=1 の間は、追加するページを代わりに出す。
// フィーチャートグル plugins が Off の間は、me.tsx がこの一覧を描かず、項目は「シークレット」のままにする

type Plugin = ListRow<"plugins.list">;
export type PluginCounts = { all: number; enabled: number };

// onCount は、読めた数を設定の項目の行へ返す。読めていなければ null。group は、アカウントグループを 2 つ以上持つ人が選んでいるもの。
// projects は、見えるプロジェクトの ID と名前（読めていなければ null）。ready は、フロントの送信の口がそろったか
type Props = { projects: ReadonlyMap<string, string> | null; client: RouteClient<"R14">; io: ScreenIo; group: GroupScope | undefined; teams: ConnectorTeams; ready: boolean; onCount: (counts: PluginCounts | null) => void };

const MATCHES: Record<PluginKind, (plugin: Plugin) => boolean> = { all: () => true, connectors: () => false, skills: isSkillOnly };

/** 「プラグインとシークレット」の項目の中で切り替える表示。id は ?item= の値 */
export const PLUGIN_SECRET_VIEWS = [
  { id: "plugins", title: "settings.me.plugins" },
  { id: "secrets", title: "settings.secrets.title" },
] as const satisfies readonly ItemView[];

/** 「プラグインとシークレット」の中身。plugins が null（トグルが Off）なら、シークレットだけを切り替え無しで出す。隠した表示も描いておき、件数を行へ返せるようにする */
export function PluginsAndSecrets({ plugins, secrets }: { plugins: ReactNode; secrets: ReactNode }) {
  const { t } = useI18n();
  const { open, show } = useOpenItem();
  const adding = useSearchParams()[0].get("add") === "1";
  const shown = plugins !== null && open !== "secrets" ? "plugins" : "secrets";
  return (
    <>
      {plugins === null || (shown === "plugins" && adding) ? null : (
        <div className="nd-item-views" role="group" aria-label={t("settings.me.views")} data-part="views">
          {PLUGIN_SECRET_VIEWS.map(({ id, title }) => (
            <Button key={id} aria-pressed={shown === id} onClick={() => show(id)}>
              {t(title)}
            </Button>
          ))}
        </div>
      )}
      {plugins === null ? null : <div hidden={shown !== "plugins"}>{plugins}</div>}
      <div hidden={shown !== "secrets"}>{secrets}</div>
    </>
  );
}

/** 使えるコネクタの種類が無い人には、コネクタを読みも出しもしない */
export function PluginList(props: Props) {
  const flags = useContext(FeatureFlagsContext);
  const types = connectorsOn(flags);
  const canAddCustom = customConnectorsOn(flags);
  return types.length === 0 && !canAddCustom ? <Plugins {...props} connectors={null} /> : <PluginsWithConnectors {...props} usable={{ types, canAddCustom }} />;
}

function PluginsWithConnectors({ usable, ...props }: Props & { usable: UsableConnectors }) {
  return <Plugins {...props} connectors={useConnectors(props.client, props.io, usable, props.group, props.teams, props.ready)} />;
}

const READ_PLUGINS: ReadSpec<"R14", Plugin[]> = {
  reads: [{ op: "plugins.list", item: {}, pages: "all" }],
  snapshot: { kind: "plugins", targetId: "self" },
  offline: "readable",
  returnTo: "/me",
  select: (parts) => rowsOf<Plugin>(parts["plugins.list"]),
};

type PluginsRead = ScreenReadView<Plugin[]>;

function usePluginsRead(client: Props["client"], io: ScreenIo): PluginsRead {
  const read = useScreenRead(READ_PLUGINS, client, io);
  const { reload } = read;
  // つながらないまま開いたら、つながったときに読む
  const unreadOffline = io.online() && read.kind === "offline";
  useEffect(() => {
    if (unreadOffline) reload();
  }, [unreadOffline, reload]);
  return read;
}

/** 有効と無効の切り替え・使うプロジェクト・更新・削除。shown は、押した結果を重ねた一覧。読めていなければ null */
function usePluginActions(client: Props["client"], io: ScreenIo, read: PluginsRead, connectors: Connectors | null) {
  const plugins = valueOf(read);
  const save = useInstantSave<Plugin, "R14">(client, io, {
    returnTo: "/me",
    read,
    stateOf: (id) => plugins?.find(({ plugin_id }) => plugin_id === id),
    versionOf: ({ version }) => version,
    confirmed: ({ version }, after) => ({ ...after, version: version as number }),
    // not_found は、リポジトリでなく、ほかで削除した行のことがある
    rejectedKey: (_status, reason) => (reason === "not_found" ? reasonKey(reason) : refusedKey(reason)),
  });
  const removal = usePluginRemoval(client, io);
  const press = (change: Change<Plugin>) => {
    removal.clear();
    connectors?.clear();
    save.press(change);
  };
  const toggle = (plugin: Plugin) => {
    const { plugin_id, name } = plugin;
    press({
      target: plugin_id,
      part: "enabled",
      next: (now) => ({ ...now, enabled: !plugin.enabled }),
      call: (after, base) => ({ op: "plugins.update", values: { enabled: after.enabled }, ids: { plugin_id }, check: { version: base.version } }),
      landed: (now, after) => now.enabled === after.enabled,
      done: { key: plugin.enabled ? "screens.plugins.turnedOff" : "screens.plugins.turnedOn", params: { name } },
      undo: { done: { key: "screens.plugins.undone", params: { name } } },
    });
  };
  const use = (plugin: Plugin, spot: UseSpot) => {
    const { plugin_id, name } = plugin;
    press(projectChange(plugin, spot, { target: plugin_id, name, send: (values, version) => ({ op: "plugins.update", values, ids: { plugin_id }, check: { version } }) }));
  };
  // contents は、読めていた新しい中身。元に戻すと、前の SHA へ戻す
  const update = (plugin: Plugin, sha: Plugin["commit_sha"], contents: Plugin["contents"]) => {
    const { plugin_id, name } = plugin;
    press({
      target: plugin_id,
      part: "version",
      next: (now) => ({ ...now, commit_sha: sha, previous_commit_sha: now.commit_sha, latest_commit_sha: null, contents }),
      call: (after, base) => ({ op: "plugins.update", values: { commit_sha: after.commit_sha }, ids: { plugin_id }, check: { version: base.version } }),
      landed: (now, after) => now.commit_sha === after.commit_sha,
      done: { key: "screens.plugins.version.done", params: { name } },
      undo: { done: { key: "screens.plugins.undone", params: { name } } },
      // 名前と中身は、替えた SHA のものを読み直す
      onSaved: read.reload,
    });
  };
  const remove = (plugin: Plugin) => {
    save.clear();
    connectors?.clear();
    void removal.remove(plugin);
  };
  return { save, removal, shown: plugins?.map((plugin) => save.shown(plugin.plugin_id) ?? plugin) ?? null, toggle, use, update, remove };
}
type PluginActions = ReturnType<typeof usePluginActions>;

type Found = { plugins: readonly Plugin[]; linked: NonNullable<Connectors["rows"]>; isNothing: boolean };

/** 種類と検索の語に当たるもの */
function foundIn(shown: readonly Plugin[] | null, connectors: Connectors | null, kind: PluginKind, find: string): Found {
  const word = find.trim().toLowerCase();
  const plugins = shown?.filter((plugin) => MATCHES[kind](plugin) && plugin.name.includes(word)) ?? [];
  if (connectors === null || kind === "skills") return { plugins, linked: [], isNothing: plugins.length === 0 };
  const linked = connectors.rows?.filter(({ connector }) => connectors.nameOf(connector).toLowerCase().includes(word)) ?? [];
  // コネクタを読めていない間は、何も無いとは言わない
  return { plugins, linked, isNothing: plugins.length === 0 && linked.length === 0 && connectors.rows !== null };
}

function Plugins({ client, io, group, projects, onCount, connectors }: Props & { connectors: Connectors | null }) {
  const { t } = useI18n();
  const online = io.online();
  const read = usePluginsRead(client, io);
  const actions = usePluginActions(client, io, read, connectors);
  const { shown, removal } = actions;
  const linked = connectors?.rows ?? [];
  const all = shown === null ? null : shown.length + linked.length;
  const enabled = [...(shown ?? []), ...linked].filter((one) => one.enabled).length;
  useEffect(() => onCount(all === null ? null : { all, enabled }), [all, enabled, onCount]);

  const adding = useSearchParams()[0].get("add") === "1";
  const [find, setFind] = useState("");
  const [kind, setKind] = useState<PluginKind>("all");
  // 最後に押した行。まとまりを移ると行が作り直されるので、フォーカスを返すのに使う
  const touched = useRef<string | null>(null);
  if (adding) return <PluginAdd {...{ client, io, connectors }} plugins={valueOf(read)} />;

  const found = foundIn(shown, connectors, kind, find);
  return (
    <section className="nd-plugins" data-part="plugins">
      <ListNotes {...{ read, online, connectors, found }} isShared={group !== undefined} />
      <RemovalNotice notice={removal.notice} busy={removal.busy} online={online} />
      {shown === null ? null : (
        <>
          <input type="search" aria-label={t("screens.plugins.find")} placeholder={t("screens.plugins.find")} value={find} onChange={(event) => setFind(event.target.value)} />
          <KindSwitch kind={kind} onKind={setKind} />
          {found.isNothing ? <NothingFound isEmpty={all === 0 && kind === "all"} /> : null}
          <PluginGroup isOn {...{ client, io, found, connectors, projects, online, actions, touched }} />
          <PluginGroup isOn={false} {...{ client, io, found, connectors, projects, online, actions, touched }} />
          <RemainingNote remaining={shown.find((row) => row.unplaced_remaining !== undefined)?.unplaced_remaining} all={t("screens.plugins.unplaced.all")} />
          {kind === "connectors" ? null : <BuiltIn />}
          <p>
            <Link data-part="add-more" to={pluginAddPath}>
              {t("screens.plugins.add.open")}
            </Link>
          </p>
        </>
      )}
    </section>
  );
}

/** 一覧の上の案内と、つながらない・読めないの知らせ */
function ListNotes({ read, online, connectors, found, isShared }: { read: PluginsRead; online: boolean; connectors: Connectors | null; found: Found; isShared: boolean }) {
  const { t } = useI18n();
  return (
    <>
      <DifferenceGuide at="plugins" />
      {isShared ? <p className="nd-note">{t("screens.accountGroups.pluginsShared")}</p> : null}
      {online ? null : <p role="status">{t("screens.plugins.offline")}</p>}
      {read.kind === "loading" ? <p role="status">{t("common.loading")}</p> : null}
      {isReadFailed(read, online) ? (
        <div role="alert">
          <p>{t("screens.plugins.unread")}</p>
          <Button variant="primary" onClick={read.reload}>
            {t("screens.plugins.readAgain")}
          </Button>
        </div>
      ) : null}
      {connectors === null ? null : (
        <>
          <ConnectorsUnread {...{ connectors, online }} />
          {found.linked.some(({ connection_id }) => connection_id === connectors.at) ? null : <ConnectorNotes {...{ connectors, online }} />}
        </>
      )}
    </>
  );
}

/** 当てはまるものが無いときの文。isEmpty は、絞っていなくても 1 つも無いか */
function NothingFound({ isEmpty }: { isEmpty: boolean }) {
  const { t } = useI18n();
  return (
    <>
      <p data-part="nothing">{t(isEmpty ? "screens.plugins.empty" : "screens.plugins.none")}</p>
      {isEmpty ? (
        <p>
          <Link className="nd-button" data-variant="primary" data-part="add-first" to={pluginAddPath}>
            {t("screens.plugins.add.title")}
          </Link>
        </p>
      ) : null}
    </>
  );
}

/** nd-factory が初めから渡すもの */
function BuiltIn() {
  const { t } = useI18n();
  return (
    <details data-part="built-in">
      <summary>{t("screens.plugins.builtIn.title")}</summary>
      <p>
        <strong>ndf</strong> <span className="nd-badge">{t("screens.plugins.kind.plugin")}</span>
      </p>
      <p className="nd-note">{t("screens.plugins.builtIn.ndf")}</p>
    </details>
  );
}

type GroupProps = Pick<Props, "client" | "io" | "projects"> & { isOn: boolean; found: Found; connectors: Connectors | null; online: boolean; actions: PluginActions; touched: ItemProps["touched"] };

/** 有効か無効のまとまり。コネクタを先に分けて並べる */
function PluginGroup({ client, io, isOn, found, connectors, projects, online, actions, touched }: GroupProps) {
  const { t } = useI18n();
  const { save, removal } = actions;
  const rows = found.plugins.filter((plugin) => plugin.enabled === isOn);
  const linkedRows = found.linked.filter((row) => row.enabled === isOn);
  if (rows.length === 0 && linkedRows.length === 0) return null;
  const title = t(isOn ? "screens.plugins.on" : "screens.plugins.off");
  return (
    <section aria-label={title} data-group={isOn ? "on" : "off"}>
      <h2>{title}</h2>
      {connectors === null || linkedRows.length === 0 ? null : (
        <>
          <h3>{t("screens.plugins.connectors")}</h3>
          <ul className="nd-plugin-rows">
            {linkedRows.map((row) => (
              <ConnectorItem key={row.connection_id} {...{ client, io, row, connectors, projects, online }} />
            ))}
          </ul>
        </>
      )}
      {rows.length === 0 ? null : (
        <>
          {linkedRows.length === 0 ? null : <h3>{t("screens.connectors.others")}</h3>}
          <ul className="nd-plugin-rows">
            {rows.map((plugin) => (
              <PluginItem key={plugin.plugin_id} {...{ client, io, plugin, projects, online, save, actions, touched }} busy={removal.busy} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

type ItemProps = Pick<Props, "client" | "io" | "projects"> & {
  plugin: Plugin;
  online: boolean;
  busy: boolean;
  save: InstantSave<Plugin>;
  actions: PluginActions;
  touched: { current: string | null };
};
const PARTS = ["enabled", "projects", "version"];

function PluginItem({ client, io, plugin, projects, online, busy, save, actions, touched }: ItemProps) {
  const { t } = useI18n();
  const { plugin_id: id, name } = plugin;
  const [open, setOpen] = useState(false);
  const [looking, setLooking] = useState(false);
  const more = useId();
  const box = useRef<HTMLInputElement>(null);
  // latest_commit_sha は、この項目ができる前に端末へ置いた写しには無い
  const latest = (plugin.latest_commit_sha as Plugin["latest_commit_sha"] | undefined) ?? null;
  // 「更新する」は、押すと消える
  useEffect(() => {
    if (touched.current === id && document.activeElement === document.body) box.current?.focus();
  }, [id, touched, latest]);
  return (
    <li data-plugin={name} data-save-part="enabled" onClickCapture={() => (touched.current = id)}>
      <div className="nd-plugin-row">
        <div>
          <strong>{name}</strong> <span className="nd-badge">{t(`screens.plugins.kind.${plugin.kind}`)}</span>
          {latest === null ? null : (
            <span className="nd-badge" data-part="has-new">
              {t("screens.plugins.version.has")}
            </span>
          )}
          {plugin.added_by_agent ? <span className="nd-badge">{t("screens.plugins.byAgent")}</span> : null}
          {plugin.repository === null ? null : <p className="nd-note">{t("screens.plugins.source", { repository: plugin.repository })}</p>}
        </div>
        <input ref={box} type="checkbox" role="switch" checked={plugin.enabled} disabled={!online || busy} aria-label={t("screens.plugins.use", { name })} onChange={() => actions.toggle(plugin)} />
        <Button aria-label={t("screens.plugins.more", { name })} aria-expanded={open} aria-controls={open ? more : undefined} onClick={() => setOpen(!open)}>
          ⋯
        </Button>
      </div>
      {/* unplaced_reasons は、この項目ができる前に端末へ置いた写しには無い */}
      {plugin.enabled
        ? (plugin.unplaced_reasons as Plugin["unplaced_reasons"] | undefined)?.map((reason) => (
            <p key={reason} data-part="unplaced">
              {t("screens.plugins.unplaced.title")} {t(`screens.plugins.unplaced.${reason}`)}
            </p>
          ))
        : null}
      <SaveResult save={save} target={id} part="enabled" online={online} />
      <SaveResult save={save} target={id} part="version" online={online} />
      {open ? (
        <div id={more} className="nd-plugin-more" data-part="more">
          {latest === null ? null : <NewVersion key={latest} {...{ client, io, plugin }} sha={latest} busy={busy || save.saving(id, "version")} onUpdate={(contents) => actions.update(plugin, latest, contents)} />}
          <ProjectChoice row={plugin} target={id} {...{ projects, online, busy, save }} onChange={(spot) => actions.use(plugin, spot)} />
          <div className="nd-plugin-kinds">
            <Button aria-expanded={looking} onClick={() => setLooking(!looking)}>
              {t(looking ? "screens.plugins.closeLook" : "screens.plugins.look")}
            </Button>
            <Button needsConnection={!online} busy={busy || PARTS.some((part) => save.saving(id, part))} onClick={() => actions.remove(plugin)}>
              {t("screens.plugins.remove")}
            </Button>
          </div>
          {!looking ? null : plugin.contents === null ? <p className="nd-note">{t("screens.plugins.noContents")}</p> : <PluginContents contents={plugin.contents} />}
        </div>
      ) : null}
    </li>
  );
}

// 削除の結果と「元に戻す」。押した行は消えるので、ここへフォーカスを移す
function RemovalNotice({ notice, busy, online }: { notice: Notice | null; busy: boolean; online: boolean }) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice !== null) (box.current?.querySelector("button") ?? box.current)?.focus();
  }, [notice]);
  if (notice === null) return busy ? <p role="status">{t("screens.plugins.working")}</p> : null;
  const text: MessageKey = notice.key;
  return (
    <div ref={box} tabIndex={-1} className="nd-save-result" data-part="removal">
      <p className={notice.alert ? "nd-error" : "nd-result"} role={notice.alert ? "alert" : "status"}>
        {t(text, { name: notice.name })}
      </p>
      {notice.undo === null ? null : (
        <Button needsConnection={!online} busy={busy} onClick={notice.undo}>
          {t("instantSave.undo")}
        </Button>
      )}
    </div>
  );
}
