import { type Connector, CONNECTORS, connectorsOn } from "@nd-factory/contracts/connectors";
import { useContext, useEffect, useState } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { pluginsPath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { projectChange } from "./me-plugin-more.tsx";
import type { Used } from "./plugin-removal.ts";
import type { Project } from "./project-item.ts";
import { groupNameOf } from "./shared/account-groups.ts";
import { DifferenceGuide } from "./shared/difference-guide.tsx";
import { SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { isReadFailed, type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";

// プロジェクトの設定の「プラグイン」（docs/nd-factory/connectors.md の「コネクタの出し方」）。本人が追加したプラグインとコネクタを、このプロジェクトで使うかを選ぶ。
// 本人だけの選択なので、オーナーでなくても変えられる。追加・有効と無効・切断は、アカウントの「プラグイン」で行う

type Plugin = ListRow<"plugins.list">;
type Connection = ListRow<"connections.list">;
type Row = Used & { readonly enabled: boolean; readonly version: number };

/** 追加したものの数と、このプロジェクトで使うものの数 */
export type UseCounts = { readonly all: number; readonly used: number };

type Props = { client: RouteClient<"R28">; io: ScreenIo; returnTo: string; project: Project; onCount: (counts: UseCounts | null) => void };

const LISTS = { plugins: { list: "plugins.list", update: "plugins.update", id: "plugin_id" }, connectors: { list: "connections.list", update: "connections.update", id: "connection_id" } } as const;
type ListKind = keyof typeof LISTS;

const specOf = <S,>(kind: ListKind, returnTo: string): ReadSpec<"R28", S[]> => ({
  reads: [{ op: LISTS[kind].list, item: {}, pages: "all" }],
  offline: "unreadable",
  returnTo,
  select: (parts) => rowsOf<S>(parts[LISTS[kind].list]),
});

type ListProps<S> = Props & {
  kind: ListKind;
  idOf: (row: S) => string;
  nameOf: (row: S) => string;
  /** 名前に添える印 */
  badgesOf: (row: S) => readonly string[];
  isListed?: (row: S) => boolean;
};

/** 1 種類の一覧と、使うかのチェック。押したらすぐ保存する */
function UseList<S extends Row>({ client, io, returnTo, project, onCount, kind, idOf, nameOf, badgesOf, isListed = () => true }: ListProps<S>) {
  const { t } = useI18n();
  const online = io.online();
  const { project_id, name: projectName } = project;
  const [spec] = useState(() => specOf<S>(kind, returnTo));
  const read = useScreenRead(spec, client, io);
  const listed = valueOf(read);
  const save = useInstantSave<S, "R28">(client, io, {
    returnTo,
    read,
    stateOf: (id) => listed?.find((row) => idOf(row) === id),
    versionOf: ({ version }) => version,
    confirmed: ({ version }, after) => ({ ...after, version: version as number }),
  });
  const rows = listed?.filter(isListed).map((row) => save.shown(idOf(row)) ?? row) ?? null;
  const isUsed = ({ project_ids }: S) => project_ids.includes(project_id);
  const all = rows?.length ?? null;
  const used = rows?.filter((row) => row.enabled && isUsed(row)).length ?? 0;
  useEffect(() => onCount(all === null ? null : { all, used }), [all, used, onCount]);
  const { update, id: key } = LISTS[kind];
  const change = (row: S) => {
    const id = idOf(row);
    save.press(projectChange(row, { id: project_id, name: projectName }, { target: id, name: nameOf(row), send: (values, version) => ({ op: update, values, ids: { [key]: id }, check: { version } }) }));
  };
  return (
    <>
      {read.kind === "loading" ? <p role="status">{t("common.loading")}</p> : null}
      {isReadFailed(read, online) ? (
        <div role="alert" data-part={`${kind}-unread`}>
          <p>{t(kind === "plugins" ? "screens.plugins.unread" : "screens.connectors.unread")}</p>
          <Button onClick={read.reload}>{t("screens.plugins.readAgain")}</Button>
        </div>
      ) : null}
      {rows === null || rows.length === 0 ? null : (
        <div className="nd-plugin-projects" data-part={`use-${kind}`}>
          {kind === "connectors" ? <p className="nd-note">{t("screens.projectSettings.plugins.connectorHint")}</p> : null}
          {rows.map((row) => (
            <div key={idOf(row)} data-use={nameOf(row)} data-save-part="projects">
              <label>
                <input type="checkbox" checked={isUsed(row)} disabled={!online} onChange={() => change(row)} />
                <span>
                  {[nameOf(row), ...(row.enabled ? [] : [t("screens.plugins.off")]), ...badgesOf(row)].map((text, n) =>
                    n === 0 ? (
                      text
                    ) : (
                      <span key={text}>
                        {" "}
                        <span className="nd-badge">{text}</span>
                      </span>
                    ),
                  )}
                </span>
              </label>
              <SaveResult save={save} target={idOf(row)} part="projects" online={online} />
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function UsedConnectors({ types, ...props }: Props & { types: readonly Connector[] }) {
  const { t, locale } = useI18n();
  const { accountGroups } = useContext(SessionFeedContext);
  return (
    <UseList<Connection>
      {...props}
      kind="connectors"
      idOf={({ connection_id }) => connection_id}
      nameOf={({ connector }) => CONNECTORS.find(({ id }) => id === connector)?.name[locale] ?? connector}
      badgesOf={({ account_group, stopped_teams }) => {
        // 同じ種類を、アカウントグループごとに 1 つずつつなげる
        const group = account_group === "any" ? t("screens.accountGroups.any") : groupNameOf(accountGroups, account_group ?? undefined, t);
        const isStopped = stopped_teams.some(({ team_id }) => team_id === props.project.team_id);
        return [t("screens.plugins.kind.connector"), ...(group === null ? [] : [group]), ...(isStopped ? [t("screens.connectors.states.stopped")] : [])];
      }}
      isListed={({ connector }) => types.some(({ id }) => id === connector)}
    />
  );
}

export function ProjectPlugins({ onCount, ...props }: Props) {
  const { t } = useI18n();
  const types = connectorsOn(useContext(FeatureFlagsContext));
  const [plugins, setPlugins] = useState<UseCounts | null>(null);
  const [connectors, setConnectors] = useState<UseCounts | null>(null);
  // 使えるコネクタの種類が無い人には、コネクタを読みも出しもしない
  const counts = types.length === 0 ? [plugins] : [plugins, connectors];
  const read = counts.filter((one) => one !== null);
  const all = read.length < counts.length ? null : read.reduce((sum, one) => sum + one.all, 0);
  const used = read.reduce((sum, one) => sum + one.used, 0);
  useEffect(() => onCount(all === null ? null : { all, used }), [all, used, onCount]);
  return (
    <section aria-label={t("settings.me.plugins")} data-section="plugins">
      <DifferenceGuide at="plugins" />
      <p className="nd-note">{t("screens.projectSettings.plugins.lead")}</p>
      {types.length === 0 ? null : <UsedConnectors {...props} types={types} onCount={setConnectors} />}
      <UseList<Plugin> {...props} kind="plugins" onCount={setPlugins} idOf={({ plugin_id }) => plugin_id} nameOf={({ name }) => name} badgesOf={({ kind }) => [t(`screens.plugins.kind.${kind}`)]} />
      {all === 0 ? <p data-part="nothing">{t("screens.projectSettings.plugins.none")}</p> : null}
      <p>
        <Link to={pluginsPath}>{t("screens.projectSettings.plugins.manage")}</Link>
      </p>
    </section>
  );
}
