import type { Connector } from "@nd-factory/contracts/connectors";
import { SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import { type ReactNode, useEffect, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { Locale } from "../i18n/locales.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { fold, includesWords, wordsOf } from "./frame/search-candidates.ts";
import { ConnectorNotes, ConnectorOffer, type Connectors, ConnectorsUnread, isAddMark, registryMark } from "./me-connectors.tsx";
import { isSkillOnly, placeText, type PluginAdding, PluginAddingAsk, PluginOffer, refusedKey, useInView, usePluginAdding } from "./me-plugin-offer.tsx";
import { type Entry, type Folder, type Place, placeKey, type PluginFolders, type RegistrySearch, useOfficialList, usePluginFolders, useRegistrySearch } from "./me-plugin-reads.ts";

// 追加のページの検索と、まとまりの一覧（docs/nd-factory/plugins.md の「検索して追加するページ」）

type Plugin = ListRow<"plugins.list">;

const KINDS = ["all", "connectors", "skills"] as const;
export type PluginKind = (typeof KINDS)[number];

const GROUPS = ["connectors", "official", "own", "registry"] as const;
type GroupId = (typeof GROUPS)[number];
// GitHub のリポジトリから入れるもののまとまり
type PlacedId = Exclude<GroupId, "connectors" | "registry">;
const PLACED = ["official", "own"] as const satisfies readonly PlacedId[];
const GROUP_TITLES: Readonly<Record<GroupId, MessageKey>> = {
  connectors: "screens.plugins.connectors",
  official: "screens.plugins.add.official",
  own: "screens.plugins.add.own",
  registry: "screens.plugins.add.registry",
};
// 切り替えごとに出すまとまり
const SHOWN: Readonly<Record<PluginKind, readonly GroupId[]>> = { all: GROUPS, connectors: ["connectors", "registry"], skills: ["official", "own"] };

// 検索の語の長さの上限（操作の上限）
const QUERY_MAX = 200;
// 検索していない間に、まとまりごとに出す数
const FEW = 2;

// 一覧の 1 件。words は、検索で当てる文
type Offer = { key: string; name: string; title: string; description: string | null; words: string; kind: "plugin" | "skill"; place: Place };
type Group = { id: PlacedId; rows: readonly Offer[]; hasMore: boolean; unread: readonly Offer[]; total: number };

function offerOf({ name, title, description, kind, place }: Entry, locale: Locale): Offer[] {
  // コネクタは、種類の宣言から並べる
  if (place === null || kind === "connector") return [];
  const words = [name, title.en, title.ja, description.en, description.ja].join("\n");
  const use = description[locale] ?? description.en;
  return [{ key: placeKey(place), name, title: title[locale] ?? title.en, description: use === "" ? null : use, words, kind, place }];
}

// 入れたもののうち、公式の一覧に無いもの。API は用途を返さない
function ownOffers(plugins: readonly Plugin[], official: readonly Offer[]): readonly Offer[] {
  const listed = new Set(official.map(({ key }) => key));
  return plugins.flatMap(({ name, kind, repository, path, commit_sha }): Offer[] => {
    if (repository === null || path === null || listed.has(placeKey({ repository, path }))) return [];
    return [{ key: placeKey({ repository, path }), name, title: name, description: null, words: [name, repository].join("\n"), kind, place: { repository, path, commit_sha } }];
  });
}

const folderIn = (known: PluginFolders["known"], key: string): Folder | null => {
  const found = known[key];
  return found === undefined || "refused" in found ? null : found;
};

// まとまりに出す行。Skill だけを持つかは中身を読まないと分からないので、「Skills」では確かめたものだけを出し、足りない間は unread に残りを入れる
function groupOf(id: PlacedId, hits: readonly Offer[], kind: PluginKind, limit: number, known: PluginFolders["known"]): Group {
  if (kind !== "skills") return { id, rows: hits.slice(0, limit), hasMore: hits.length > limit, unread: [], total: hits.length };
  const found = hits.filter(({ key }) => {
    const folder = folderIn(known, key);
    return folder !== null && isSkillOnly(folder);
  });
  const unread = found.length > limit ? [] : hits.filter(({ key }) => known[key] === undefined);
  return { id, rows: found.slice(0, limit), hasMore: found.length > limit, unread, total: hits.length };
}

// 1 つのサービスに方法が 2 つ以上あるときの、勧める順と案内（docs/nd-factory/connectors.md の「コネクタとシークレットの違い」）。ほかのツールは、値で使うほうを先に勧める
const TOOL_FIRST: ReadonlySet<string> = new Set(["slack", "gcp_adc", "gcp_project"]);
const WITH_FEDERATION: ReadonlySet<string> = new Set(["aws_sso", "gcp_adc", "gcp_project"]);

/** 値で使えるサービスのうち、検索の語が名前の初めに当たるもの */
function secretToolsFor(query: string) {
  const words = wordsOf(query).filter((word) => word.length > 1);
  return SECRET_TOOLS.filter((tool) => "names" in tool && [tool.name.ja, tool.name.en, ...(tool.aliases ?? [])].some((name) => words.some((word) => fold(name).startsWith(word))));
}

/** 使えるコネクタの種類のうち、検索の語が名前か用途に当たるもの */
const typesFor = (types: readonly Connector[], query: string): readonly Connector[] => types.filter(({ name, use }) => includesWords([name.en, name.ja, use.en, use.ja].join("\n"), query));

const edgeKey = (id: PlacedId) => `edge:${id}`;

export function KindSwitch({ kind, onKind }: { kind: PluginKind; onKind: (kind: PluginKind) => void }) {
  const { t } = useI18n();
  return (
    <div className="nd-plugin-kinds" role="group" aria-label={t("screens.plugins.kinds")}>
      {KINDS.map((value) => (
        <Button key={value} aria-pressed={kind === value} onClick={() => onKind(value)}>
          {t(`screens.plugins.${value}`)}
        </Button>
      ))}
    </div>
  );
}

type Props = { client: RouteClient<"R14">; io: ScreenIo; plugins: readonly Plugin[] | null; connectors: Connectors | null };

/** 今見えている行のキーと、行ごとの出入りの受け手 */
function useKeysInView() {
  const [inView, setInView] = useState<ReadonlySet<string>>(new Set());
  const viewed = (key: string) => (isIn: boolean) =>
    setInView((now) => {
      if (now.has(key) === isIn) return now;
      const next = new Set(now);
      if (isIn) next.add(key);
      else next.delete(key);
      return next;
    });
  return { inView, viewed };
}

type Query = { find: string; kind: PluginKind; isFew: (id: GroupId) => boolean };

/** GitHub のリポジトリから入れるものの、まとまりごとの行。出している行の中身も読みに行く */
function usePlacedGroups({ client, io, plugins }: Omit<Props, "connectors">, { find, kind, isFew }: Query) {
  const { locale } = useI18n();
  const { official: listed, again } = useOfficialList(client, io);
  const folders = usePluginFolders(client, io);
  const { inView, viewed } = useKeysInView();
  const unlisted = listed !== undefined && "refused" in listed ? listed.refused : null;
  const official = listed === undefined || "refused" in listed ? [] : listed.flatMap((entry) => offerOf(entry, locale));
  // 公式の一覧を読み終えるまでは、どれが自分で足したものかを分けられない
  const offers: Readonly<Record<PlacedId, readonly Offer[]>> = { official, own: listed === undefined ? [] : ownOffers(plugins ?? [], official) };
  const groups = PLACED.filter((id) => SHOWN[kind].includes(id)).map((id) => groupOf(id, offers[id].filter(({ words }) => includesWords(words, find)), kind, isFew(id) ? FEW : Infinity, folders.known));
  // 数件だけ出している間のほかは、見えているものの中身だけを読む（公式の一覧は数百件あり、すべて読むと GitHub の呼び出しの上限に近づく）
  const wanted = groups.flatMap(({ id, rows, unread }) => (isFew(id) ? [...rows, ...unread] : [...rows.filter(({ key }) => inView.has(key)), ...(inView.has(edgeKey(id)) ? unread : [])]));
  useEffect(() => folders.want(wanted.flatMap(({ place }) => place ?? [])));
  return {
    groups: groups.filter(({ rows, unread }) => rows.length > 0 || unread.length > 0),
    folders,
    viewed,
    isLoading: io.online() && listed === undefined,
    refused: unlisted ?? folders.stopped,
    again: () => {
      again();
      folders.again();
    },
  };
}
type PlacedGroups = ReturnType<typeof usePlacedGroups>;

/** 検索の語と種類の切り替え。「すべて表示」を押したまとまりのほかは、検索していない間、数件だけ出す */
function usePluginQuery() {
  const [find, setFind] = useState("");
  const [kind, setKind] = useState<PluginKind>("all");
  // 「すべて表示」を押したまとまり
  const [opened, setOpened] = useState<ReadonlySet<GroupId>>(new Set());
  const isIdle = wordsOf(find).length === 0;
  return {
    find,
    setFind,
    kind,
    setKind,
    isIdle,
    isFew: (id: GroupId) => isIdle && !opened.has(id),
    onAll: (id: GroupId) => setOpened((now) => new Set([...now, id])),
  };
}

/** 検索の語と種類に当たる、まとまりごとのもの。isNothing は、すべてを読み終えて 1 つも無いとき */
function usePluginHits({ client, io, plugins, connectors }: Props, { find, kind, isIdle, isFew }: ReturnType<typeof usePluginQuery>) {
  // MCP Registry は件数が多いので、語で探したときだけ出す
  const canSearchRegistry = connectors?.canAddCustom === true && !isIdle && SHOWN[kind].includes("registry");
  const registry = useRegistrySearch(client, io, canSearchRegistry ? find.trim().slice(0, QUERY_MAX) : null);
  const placed = usePlacedGroups({ client, io, plugins }, { find, kind, isFew });
  const types = connectors === null || !SHOWN[kind].includes("connectors") ? [] : typesFor(connectors.types, find);
  const tools = secretToolsFor(find);
  const isRead = !placed.isLoading && placed.refused === null && !registry.isLoading && registry.refused === null;
  const isNothing = io.online() && isRead && [tools, types, placed.groups, registry.entries].every(({ length }) => length === 0);
  return { registry, placed, types, tools, isNothing };
}

export function PluginSearch(props: Props) {
  const { client, io, plugins, connectors } = props;
  const { t } = useI18n();
  const online = io.online();
  const adding = usePluginAdding(client, io, plugins);
  const query = usePluginQuery();
  const { find, kind, isIdle, isFew, onAll } = query;
  const { registry, placed, types, tools, isNothing } = usePluginHits(props, query);
  const { groups, refused, isLoading } = placed;
  const byValue = <ValueOffers tools={tools} />;
  const isValueFirst = !tools.some(({ id }) => TOOL_FIRST.has(id));

  return (
    <>
      <input type="search" aria-label={t("screens.plugins.add.search")} placeholder={t("screens.plugins.add.searchHint")} value={find} onChange={(event) => query.setFind(event.target.value)} />
      <KindSwitch kind={kind} onKind={query.setKind} />
      {online ? null : <p role="status">{t("screens.plugins.add.offline")}</p>}
      {isLoading ? <p role="status">{t("common.loading")}</p> : null}
      {refused === null ? null : <Unread refused={refused} online={online} onAgain={placed.again} />}
      {isValueFirst ? byValue : null}
      {connectors === null || types.length === 0 ? null : <ConnectorGroup {...{ types, connectors, online, onAll }} isFew={isFew("connectors")} />}
      {groups.map((group) => (
        <PlacedGroup key={group.id} {...{ group, placed, adding, online, onAll }} />
      ))}
      {connectors === null ? null : <RegistryGroup {...{ registry, connectors, online, onAll }} />}
      {isValueFirst ? null : byValue}
      {isNothing ? (
        <p role="status" data-part="nothing">
          {isIdle ? t("screens.plugins.add.none") : t("screens.plugins.add.notFound", { word: find.trim() })}
        </p>
      ) : null}
      <PluginAddingAsk adding={adding} />
    </>
  );
}

/** 公式の一覧か中身を読めなかった理由と、「もう一度読む」 */
function Unread({ refused, online, onAgain }: { refused: string; online: boolean; onAgain: () => void }) {
  const { t } = useI18n();
  return (
    <div role="alert" data-part="unread">
      <p>{t(refusedKey(refused))}</p>
      <Button needsConnection={!online} onClick={onAgain}>
        {t("screens.plugins.readAgain")}
      </Button>
    </div>
  );
}

type OnAll = (id: GroupId) => void;

/** まとまりの見出しと中身。hasMore なら「すべて表示」を出す */
function OfferGroup({ id, hasMore, onAll, children }: { id: GroupId; hasMore: boolean; onAll: OnAll; children: ReactNode }) {
  const { t } = useI18n();
  const title = t(GROUP_TITLES[id]);
  return (
    <section aria-label={title} data-group={id}>
      <div className="nd-plugin-head">
        <h2>{title}</h2>
        {hasMore ? (
          <Button aria-label={t("screens.plugins.add.showAllOf", { name: title })} onClick={() => onAll(id)}>
            {t("screens.plugins.add.showAll")}
          </Button>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function ConnectorGroup({ types, connectors, isFew, online, onAll }: { types: readonly Connector[]; connectors: Connectors; isFew: boolean; online: boolean; onAll: OnAll }) {
  const { t } = useI18n();
  return (
    <OfferGroup id="connectors" hasMore={isFew && types.length > FEW} onAll={onAll}>
      {connectors.group === undefined ? null : <p data-part="connect-in">{t("screens.connectors.connectIn", { group: connectors.group.name })}</p>}
      <ConnectorsUnread {...{ connectors, online }} />
      {types.some(({ id }) => id === connectors.at) || isAddMark(connectors.at) ? null : <ConnectorNotes {...{ connectors, online }} />}
      <ul className="nd-plugin-rows">
        {types.slice(0, isFew ? FEW : Infinity).map((type) => (
          <ConnectorOffer key={type.id} {...{ type, connectors, online }} />
        ))}
      </ul>
    </OfferGroup>
  );
}

/** MCP Registry のうち、語に当たったもの */
function RegistryGroup({ registry: { entries, refused, isLoading, more, again }, connectors, online, onAll }: { registry: RegistrySearch; connectors: Connectors; online: boolean; onAll: OnAll }) {
  const { t } = useI18n();
  if (entries.length === 0 && refused === null && !isLoading) return null;
  return (
    <OfferGroup id="registry" hasMore={false} onAll={onAll}>
      <p className="nd-note">{t("screens.plugins.add.registryNote")}</p>
      {connectors.group === undefined ? null : <p data-part="connect-in">{t("screens.connectors.connectIn", { group: connectors.group.name })}</p>}
      <ul className="nd-plugin-rows">
        {entries.map((entry) => (
          <RegistryOffer key={entry.name} {...{ entry, connectors, online }} />
        ))}
      </ul>
      {isLoading ? <p role="status">{t("common.loading")}</p> : null}
      {refused === null ? null : (
        <div role="alert" data-part="registry-unread">
          <p>{t(refused === "catalog_unavailable" ? "screens.plugins.add.registryUnread" : refusedKey(refused))}</p>
          <Button needsConnection={!online} onClick={again}>
            {t("screens.plugins.readAgain")}
          </Button>
        </div>
      )}
      {more === null ? null : (
        <Button needsConnection={!online} onClick={more}>
          {t("screens.plugins.add.registryMore")}
        </Button>
      )}
    </OfferGroup>
  );
}

function RegistryOffer({ entry: { name, title, description, url }, connectors, online }: { entry: Entry; connectors: Connectors; online: boolean }) {
  const { t, locale } = useI18n();
  if (url === null) return null;
  const shown = title[locale] ?? title.en;
  const use = description[locale] ?? description.en;
  const mark = registryMark(name);
  return (
    <li data-offer={name}>
      <div className="nd-plugin-offer">
        <div>
          <strong>{shown}</strong> <span className="nd-badge">{t("screens.plugins.kind.connector")}</span>
          {use === "" ? null : <p data-part="description">{use}</p>}
          <p className="nd-note" data-part="from">
            {t("screens.plugins.add.registryFrom", { name, host: new URL(url).host })}
          </p>
        </div>
        <Button variant="primary" aria-label={t("screens.connectors.connectOf", { name: shown })} needsConnection={!online} busy={connectors.action.busy} onClick={() => connectors.connectUrl(url, mark)}>
          {t("screens.connectors.connect")}
        </Button>
      </div>
      {connectors.at === mark ? <ConnectorNotes {...{ connectors, online }} /> : null}
    </li>
  );
}

type PlacedProps = { placed: PlacedGroups; adding: PluginAdding; online: boolean };

function PlacedGroup({ group: { id, rows, hasMore, unread, total }, onAll, ...shared }: PlacedProps & { group: Group; onAll: OnAll }) {
  return (
    <OfferGroup {...{ id, hasMore, onAll }}>
      <ul className="nd-plugin-rows">
        {rows.map((offer) => (
          <PlacedOffer key={offer.key} id={id} offer={offer} {...shared} />
        ))}
      </ul>
      {unread.length === 0 ? null : <Checking done={total - unread.length} total={total} onView={shared.placed.viewed(edgeKey(id))} />}
    </OfferGroup>
  );
}

function PlacedOffer({ id, offer: { key, name, title, description, kind, place }, placed: { folders, viewed }, adding, online }: PlacedProps & { id: PlacedId; offer: Offer }) {
  const { t } = useI18n();
  const known = folders.known[key];
  const folder = folderIn(folders.known, key);
  return (
    <PluginOffer
      mark={{ "data-offer": name }}
      {...{ description, place, folder, adding, online }}
      name={title}
      from={id === "own" ? t("screens.plugins.source", { repository: placeText(place.repository, place.path) }) : t("screens.plugins.add.official")}
      kind={folder?.kind ?? kind}
      refused={known !== undefined && "refused" in known ? known.refused : (folder?.problem ?? null)}
      isReading={known === undefined && online && folders.stopped === null}
      isOfficial={id === "official"}
      onView={viewed(key)}
    />
  );
}

/** 値で使えるサービスの、シークレットの登録への案内。クラウドには、プロジェクトの「クラウドの連携」への案内を続ける */
function ValueOffers({ tools }: { tools: ReturnType<typeof secretToolsFor> }) {
  const { t, locale } = useI18n();
  if (tools.length === 0) return null;
  const names = [...new Set(tools.map(({ name }) => name[locale]))];
  const offer = (part: string, badge: MessageKey, text: MessageKey, link: MessageKey, to: string) => (
    <div className="nd-plugin-offer" data-part={part}>
      <div>
        <strong>{names.join(" ・ ")}</strong> <span className="nd-badge">{t(badge)}</span>
        <p className="nd-note">{t(text)}</p>
      </div>
      <Link className="nd-button" to={to}>
        {t(link)}
      </Link>
    </div>
  );
  return (
    <>
      {offer("secret", "settings.secrets.title", "screens.plugins.add.asSecret", "screens.plugins.secrets", `${routePath("R14")}?item=secrets`)}
      {tools.some(({ id }) => WITH_FEDERATION.has(id)) ? offer("federation", "screens.cloudFederation.title", "screens.plugins.add.asFederation", "screens.plugins.add.openProjects", routePath("R27")) : null}
    </>
  );
}

// 「Skills」で、まだ中身を確かめていないものがある間の行。数件だけ出している間のほかは、これが見えている間だけ続きを確かめる
function Checking({ done, total, onView }: { done: number; total: number; onView: (isIn: boolean) => void }) {
  const { t } = useI18n();
  const line = useInView<HTMLParagraphElement>(onView);
  return (
    <p ref={line} className="nd-note" data-part="checking">
      {t("screens.plugins.add.checking", { done, total })}
    </p>
  );
}
