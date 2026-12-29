import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { PLUGIN_ADD_PATH, PluginAdd, PluginContents } from "./me-plugin-add.tsx";
import { type Notice, usePluginRemoval } from "./plugin-removal.ts";
import { type ItemView, useOpenItem } from "./settings/settings-frame.tsx";
import { type InstantSave, SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";

// R14 の「プラグイン」（docs/nd-factory/plugins.md の「「プラグイン」のページ」）。アカウントに入れたプラグインと Skill の一覧・有効と無効・削除。?add=1 の間は、追加するページを代わりに出す。
// フィーチャートグル plugins が Off の間は、me.tsx がこの一覧を描かず、項目は「シークレット」のままにする

export type Plugin = ListRow<"plugins.list">;
export type PluginCounts = { all: number; enabled: number };

// onCount は、読めた数を設定の項目の行へ返す。読めていなければ null。isGrouped は、アカウントグループを 2 つ以上持つか
type Props = { client: RouteClient<"R14">; io: ScreenIo; isGrouped: boolean; onCount: (counts: PluginCounts | null) => void };

const KINDS = ["all", "connectors", "skills"] as const;
type Kind = (typeof KINDS)[number];

const isSkillOnly = ({ kind, contents }: Plugin) => kind === "skill" || (contents !== null && contents.length > 0 && contents.every((c) => c.kind === "skill"));

// コネクタの行は、まだこの一覧に無い（#2417）
const MATCHES: Record<Kind, (plugin: Plugin) => boolean> = { all: () => true, connectors: () => false, skills: isSkillOnly };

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

export function PluginList({ client, io, isGrouped, onCount }: Props) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R14", Plugin[]> => ({
      reads: [{ op: "plugins.list", item: {}, pages: "all" }],
      snapshot: { kind: "plugins", targetId: "self" },
      offline: "readable",
      returnTo: "/me",
      select: (parts) => rowsOf<Plugin>(parts["plugins.list"]),
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  const online = io.online();
  const { reload } = read;
  // つながらないまま開いたら、つながったときに読む
  const unreadOffline = online && read.kind === "offline";
  useEffect(() => {
    if (unreadOffline) reload();
  }, [unreadOffline, reload]);
  const plugins = valueOf(read);

  const save = useInstantSave<Plugin, "R14">(client, io, {
    returnTo: "/me",
    read,
    stateOf: (id) => plugins?.find(({ plugin_id }) => plugin_id === id),
    versionOf: ({ version }) => version,
    confirmed: ({ version }, after) => ({ ...after, version: version as number }),
  });
  const removal = usePluginRemoval(client, io);
  const shown = plugins?.map((plugin) => save.shown(plugin.plugin_id) ?? plugin) ?? null;
  const all = shown?.length ?? null;
  const enabled = shown?.filter((plugin) => plugin.enabled).length ?? 0;
  useEffect(() => onCount(all === null ? null : { all, enabled }), [all, enabled, onCount]);

  const adding = useSearchParams()[0].get("add") === "1";
  const [find, setFind] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  // 最後に押した行。まとまりを移ると行が作り直されるので、フォーカスを返すのに使う
  const touched = useRef<string | null>(null);

  const toggle = (plugin: Plugin) => {
    removal.clear();
    const { plugin_id, name } = plugin;
    save.press({
      target: plugin_id,
      part: "enabled",
      next: (now) => ({ ...now, enabled: !plugin.enabled }),
      call: (after, base) => ({ op: "plugins.update", values: { enabled: after.enabled }, ids: { plugin_id }, check: { version: base.version } }),
      landed: (now, after) => now.enabled === after.enabled,
      done: { key: plugin.enabled ? "screens.plugins.turnedOff" : "screens.plugins.turnedOn", params: { name } },
      undo: { done: { key: "screens.plugins.undone", params: { name } } },
    });
  };
  const remove = (plugin: Plugin) => {
    save.clear();
    void removal.remove(plugin);
  };

  const unread = read.kind === "error" || read.kind === "notFound" || read.kind === "held" || (online && read.kind === "rows" && read.failedAt !== null);
  const found = shown?.filter((plugin) => MATCHES[kind](plugin) && plugin.name.includes(find.trim().toLowerCase())) ?? [];
  const isEmpty = shown?.length === 0 && kind === "all";
  const group = (on: boolean): ReactNode => {
    const rows = found.filter((plugin) => plugin.enabled === on);
    if (rows.length === 0) return null;
    const title = t(on ? "screens.plugins.on" : "screens.plugins.off");
    return (
      <section aria-label={title} data-group={on ? "on" : "off"}>
        <h2>{title}</h2>
        <ul className="nd-plugin-rows">
          {rows.map((plugin) => (
            <PluginItem key={plugin.plugin_id} {...{ plugin, online, save, touched }} busy={removal.busy} onToggle={() => toggle(plugin)} onRemove={() => remove(plugin)} />
          ))}
        </ul>
      </section>
    );
  };

  if (adding) return <PluginAdd {...{ client, io, plugins }} />;
  return (
    <section className="nd-plugins" data-part="plugins">
      <p data-part="guide">
        {t("screens.plugins.guide")} <Link to={`${routePath("R14")}?item=secrets`}>{t("screens.plugins.secrets")}</Link>
      </p>
      {isGrouped ? <p className="nd-note">{t("screens.accountGroups.pluginsShared")}</p> : null}
      {online ? null : <p role="status">{t("screens.plugins.offline")}</p>}
      {read.kind === "loading" ? <p role="status">{t("common.loading")}</p> : null}
      {unread ? (
        <div role="alert">
          <p>{t("screens.plugins.unread")}</p>
          <Button variant="primary" onClick={reload}>
            {t("screens.plugins.readAgain")}
          </Button>
        </div>
      ) : null}
      <RemovalNotice notice={removal.notice} busy={removal.busy} online={online} />
      {shown === null ? null : (
        <>
          <input type="search" aria-label={t("screens.plugins.find")} placeholder={t("screens.plugins.find")} value={find} onChange={(event) => setFind(event.target.value)} />
          <div className="nd-plugin-kinds" role="group" aria-label={t("screens.plugins.kinds")}>
            {KINDS.map((value) => (
              <Button key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>
                {t(`screens.plugins.${value}`)}
              </Button>
            ))}
          </div>
          {found.length > 0 ? null : <p data-part="nothing">{t(isEmpty ? "screens.plugins.empty" : "screens.plugins.none")}</p>}
          {isEmpty ? (
            <p>
              <Link className="nd-button" data-variant="primary" data-part="add-first" to={PLUGIN_ADD_PATH}>
                {t("screens.plugins.add.title")}
              </Link>
            </p>
          ) : null}
          {group(true)}
          {group(false)}
          {kind === "connectors" ? null : (
            <details data-part="built-in">
              <summary>{t("screens.plugins.builtIn.title")}</summary>
              <p>
                <strong>ndf</strong> <span className="nd-badge">{t("screens.plugins.kind.plugin")}</span>
              </p>
              <p className="nd-note">{t("screens.plugins.builtIn.ndf")}</p>
            </details>
          )}
          <p>
            <Link data-part="add-more" to={PLUGIN_ADD_PATH}>
              {t("screens.plugins.add.open")}
            </Link>
          </p>
        </>
      )}
    </section>
  );
}

type ItemProps = {
  plugin: Plugin;
  online: boolean;
  busy: boolean;
  save: InstantSave<Plugin>;
  touched: { current: string | null };
  onToggle: () => void;
  onRemove: () => void;
};

function PluginItem({ plugin, online, busy, save, touched, onToggle, onRemove }: ItemProps) {
  const { t } = useI18n();
  const { plugin_id: id, name } = plugin;
  const [open, setOpen] = useState(false);
  const [looking, setLooking] = useState(false);
  const more = useId();
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (touched.current === id && document.activeElement === document.body) box.current?.focus();
  }, [id, touched]);
  return (
    <li data-plugin={name} data-save-part="enabled" onClickCapture={() => (touched.current = id)}>
      <div className="nd-plugin-row">
        <div>
          <strong>{name}</strong> <span className="nd-badge">{t(`screens.plugins.kind.${plugin.kind}`)}</span>
          {plugin.added_by_agent ? <span className="nd-badge">{t("screens.plugins.byAgent")}</span> : null}
          {plugin.repository === null ? null : <p className="nd-note">{t("screens.plugins.source", { repository: plugin.repository })}</p>}
        </div>
        <input ref={box} type="checkbox" role="switch" checked={plugin.enabled} disabled={!online || busy} aria-label={t("screens.plugins.use", { name })} onChange={onToggle} />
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
      {open ? (
        <div id={more} className="nd-plugin-more" data-part="more">
          <div className="nd-plugin-kinds">
            <Button aria-expanded={looking} onClick={() => setLooking(!looking)}>
              {t(looking ? "screens.plugins.closeLook" : "screens.plugins.look")}
            </Button>
            <Button needsConnection={!online} busy={busy || save.saving(id, "enabled")} onClick={onRemove}>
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
