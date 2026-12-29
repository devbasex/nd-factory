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
import { ConnectorNotes, ConnectorOffer, type Connectors, ConnectorsUnread } from "./me-connectors.tsx";
import { isSkillOnly, placeText, PluginAddingAsk, PluginOffer, refusedKey, useInView, usePluginAdding } from "./me-plugin-offer.tsx";
import { type Entry, type Folder, type Place, placeKey, type PluginFolders, useOfficialList, usePluginFolders } from "./me-plugin-reads.ts";
import { AskDialog } from "./shared/settings-parts.tsx";

// 追加のページの検索と、まとまりの一覧（docs/nd-factory/plugins.md の「検索して追加するページ」）

type Plugin = ListRow<"plugins.list">;

const KINDS = ["all", "connectors", "skills"] as const;
export type PluginKind = (typeof KINDS)[number];

const GROUPS = ["connectors", "official", "own"] as const;
type GroupId = (typeof GROUPS)[number];
// GitHub のリポジトリから入れるもののまとまり
type PlacedId = Exclude<GroupId, "connectors">;
const PLACED = ["official", "own"] as const satisfies readonly PlacedId[];
const GROUP_TITLES: Readonly<Record<GroupId, MessageKey>> = {
  connectors: "screens.plugins.connectors",
  official: "screens.plugins.add.official",
  own: "screens.plugins.add.own",
};
// 切り替えごとに出すまとまり
const SHOWN: Readonly<Record<PluginKind, readonly GroupId[]>> = { all: GROUPS, connectors: ["connectors"], skills: ["official", "own"] };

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

/** 値で使うほうが向くサービスのうち、検索の語が名前の初めに当たるもの */
function secretToolsFor(query: string, locale: Locale): readonly string[] {
  const words = wordsOf(query).filter((word) => word.length > 1);
  return SECRET_TOOLS.filter((tool) => "names" in tool && [tool.name.ja, tool.name.en, ...(tool.aliases ?? [])].some((name) => words.some((word) => fold(name).startsWith(word)))).map((tool) => tool.name[locale]);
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

export function PluginSearch({ client, io, plugins, connectors }: Props) {
  const { t, locale } = useI18n();
  const online = io.online();
  const { official: listed, again } = useOfficialList(client, io);
  const folders = usePluginFolders(client, io);
  const adding = usePluginAdding(client, io, plugins);
  const [find, setFind] = useState("");
  const [kind, setKind] = useState<PluginKind>("all");
  // 「すべて表示」を押したまとまり
  const [opened, setOpened] = useState<ReadonlySet<GroupId>>(new Set());
  // 今見えている行。数件だけ出している間のほかは、見えているものの中身だけを読む（公式の一覧は数百件あり、すべて読むと GitHub の呼び出しの上限に近づく）
  const [inView, setInView] = useState<ReadonlySet<string>>(new Set());
  const viewed = (key: string) => (isIn: boolean) =>
    setInView((now) => {
      if (now.has(key) === isIn) return now;
      const next = new Set(now);
      if (isIn) next.add(key);
      else next.delete(key);
      return next;
    });

  const official = listed === undefined || "refused" in listed ? [] : listed.flatMap((entry) => offerOf(entry, locale));
  // 公式の一覧を読み終えるまでは、どれが自分で足したものかを分けられない
  const offers: Readonly<Record<PlacedId, readonly Offer[]>> = { official, own: listed === undefined ? [] : ownOffers(plugins ?? [], official) };

  const isIdle = wordsOf(find).length === 0;
  const isFew = (id: GroupId) => isIdle && !opened.has(id);
  const groups = PLACED.filter((id) => SHOWN[kind].includes(id)).map((id) => groupOf(id, offers[id].filter(({ words }) => includesWords(words, find)), kind, isFew(id) ? FEW : Infinity, folders.known));
  const wanted = groups.flatMap(({ id, rows, unread }) => (isFew(id) ? [...rows, ...unread] : [...rows.filter(({ key }) => inView.has(key)), ...(inView.has(edgeKey(id)) ? unread : [])]));
  useEffect(() => folders.want(wanted.flatMap(({ place }) => place ?? [])));

  const types = connectors === null || !SHOWN[kind].includes("connectors") ? [] : typesFor(connectors.types, find);

  const refused = listed !== undefined && "refused" in listed ? listed.refused : folders.stopped;
  const isLoading = online && listed === undefined;
  const tools = secretToolsFor(find, locale);
  const isNothing = online && !isLoading && refused === null && tools.length === 0 && types.length === 0 && groups.every(({ rows, unread }) => rows.length === 0 && unread.length === 0);
  const fromOf = (id: PlacedId, { repository, path }: Place) => (id === "own" ? t("screens.plugins.source", { repository: placeText(repository, path) }) : t("screens.plugins.add.official"));

  const rowOf = (id: PlacedId, { key, name, title, description, kind: declared, place }: Offer) => {
    const known = folders.known[key];
    const folder = folderIn(folders.known, key);
    const reason = known !== undefined && "refused" in known ? known.refused : (folder?.problem ?? null);
    return (
      <PluginOffer
        key={key}
        mark={{ "data-offer": name }}
        {...{ description, place, folder, adding, online }}
        name={title}
        from={fromOf(id, place)}
        kind={folder?.kind ?? declared}
        refused={reason}
        isReading={known === undefined && online && folders.stopped === null}
        isOfficial={id === "official"}
        onView={viewed(key)}
      />
    );
  };

  const section = (id: GroupId, hasMore: boolean, children: ReactNode) => {
    const title = t(GROUP_TITLES[id]);
    return (
      <section key={id} aria-label={title} data-group={id}>
        <div className="nd-plugin-head">
          <h2>{title}</h2>
          {hasMore ? (
            <Button aria-label={t("screens.plugins.add.showAllOf", { name: title })} onClick={() => setOpened((now) => new Set([...now, id]))}>
              {t("screens.plugins.add.showAll")}
            </Button>
          ) : null}
        </div>
        {children}
      </section>
    );
  };

  return (
    <>
      <input type="search" aria-label={t("screens.plugins.add.search")} placeholder={t("screens.plugins.add.searchHint")} value={find} onChange={(event) => setFind(event.target.value)} />
      <KindSwitch kind={kind} onKind={setKind} />
      {online ? null : <p role="status">{t("screens.plugins.add.offline")}</p>}
      {isLoading ? <p role="status">{t("common.loading")}</p> : null}
      {refused === null ? null : (
        <div role="alert" data-part="unread">
          <p>{t(refusedKey(refused))}</p>
          <Button
            needsConnection={!online}
            onClick={() => {
              again();
              folders.again();
            }}
          >
            {t("screens.plugins.readAgain")}
          </Button>
        </div>
      )}
      {connectors === null || types.length === 0 ? null : (
        section(
          "connectors",
          isFew("connectors") && types.length > FEW,
          <>
            {connectors.group === undefined ? null : <p data-part="connect-in">{t("screens.connectors.connectIn", { group: connectors.group.name })}</p>}
            <ConnectorsUnread {...{ connectors, online }} />
            {types.some(({ id }) => id === connectors.at) ? null : <ConnectorNotes {...{ connectors, online }} />}
            <ul className="nd-plugin-rows">
              {types.slice(0, isFew("connectors") ? FEW : Infinity).map((type) => (
                <ConnectorOffer key={type.id} {...{ type, connectors, online }} />
              ))}
            </ul>
            <AskDialog action={connectors.action} />
          </>,
        )
      )}
      {groups.map(({ id, rows, hasMore, unread, total }) => {
        if (rows.length === 0 && unread.length === 0) return null;
        return section(
          id,
          hasMore,
          <>
            <ul className="nd-plugin-rows">{rows.map((offer) => rowOf(id, offer))}</ul>
            {unread.length === 0 ? null : <Checking done={total - unread.length} total={total} onView={viewed(edgeKey(id))} />}
          </>,
        );
      })}
      {tools.length === 0 ? null : (
        <div className="nd-plugin-offer" data-part="secret">
          <div>
            <strong>{tools.join(" ・ ")}</strong> <span className="nd-badge">{t("settings.secrets.title")}</span>
            <p className="nd-note">{t("screens.plugins.add.asSecret")}</p>
          </div>
          <Link className="nd-button" to={`${routePath("R14")}?item=secrets`}>
            {t("screens.plugins.secrets")}
          </Link>
        </div>
      )}
      {isNothing ? (
        <p role="status" data-part="nothing">
          {isIdle ? t("screens.plugins.add.none") : t("screens.plugins.add.notFound", { word: find.trim() })}
        </p>
      ) : null}
      <PluginAddingAsk adding={adding} />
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
