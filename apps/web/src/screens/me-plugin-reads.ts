import type { ItemOf, ResultOf } from "@nd-factory/contracts/operation";
import { PLUGIN_PROBLEMS } from "@nd-factory/contracts/plugins";
import { useEffect, useRef, useState } from "react";
import type { ListRow, OneItem, OpNamed, RouteClient, ScreenIo } from "../app/operations.ts";
import type { ApiReply } from "../offline/api-transport.ts";
import { handleAuthReply, type ItemResult } from "./shared/reply-verdict.ts";

// プラグインを追加するページの読み出し（docs/nd-factory/plugins.md の「検索して追加するページ」）。
// 検索の元の一覧は初めに全部読み、中身は要る行の分だけを読む

export const RETURN_TO = "/me";

export type Entry = ListRow<"plugin_catalog.list">;
type Source = Entry["source"];
export type Place = NonNullable<Entry["place"]>;
export type Catalog = OneItem<"plugin_catalog.get">;
export type Folder = Catalog["plugins"][number];
/** 読めなかった理由 */
export type Refused = { refused: string };

type ReadName = "plugin_catalog.get" | "plugin_catalog.list";
type Answer<N extends ReadName> = Extract<ResultOf<OpNamed<N>>, { ok: true }>;

const SOURCES = ["connectors", "official"] as const satisfies readonly Source[];
// 一覧の 1 ページの件数（操作の上限）
const PAGE_ROWS = 100;
// 中身を並べて読む数。API は 1 つの要求の要素を順に処理するので、1 件ずつの要求に分ける
const FOLDERS_AT_ONCE = 4;

const UNAVAILABLE: Refused = { refused: "unavailable" };

async function ask<N extends ReadName>(client: RouteClient<"R14">, io: ScreenIo, name: N, item: ItemOf<OpNamed<N>>): Promise<Answer<N> | Refused> {
  // 操作ごとの結果の型は、最後に Answer<N> で絞る
  const send = async () => (await client.call(name, [item])) as ApiReply;
  try {
    let reply = await send();
    if ((await handleAuthReply(reply, io.auth, RETURN_TO)) === "retry") reply = await send();
    if (reply.kind !== "response") return UNAVAILABLE;
    if (!reply.result.ok) return { refused: reply.result.reason };
    const first = reply.result.results[0] as ItemResult | undefined;
    if (first === undefined) return UNAVAILABLE;
    return first.ok ? (first as Answer<N>) : { refused: first.reason };
  } catch {
    // 送れなかったことは、読めないとして理由の文と「もう一度読む」で出す
    return UNAVAILABLE;
  }
}

/** リポジトリの中身。commit_sha を省くと、今の先頭を読む */
export async function readCatalog(client: RouteClient<"R14">, io: ScreenIo, query: Omit<Place, "commit_sha"> & Partial<Place>): Promise<Catalog | Refused> {
  const answer = await ask(client, io, "plugin_catalog.get", query);
  return "refused" in answer ? answer : answer.item;
}

async function readSource(client: RouteClient<"R14">, io: ScreenIo, source: Source): Promise<readonly Entry[] | Refused> {
  const entries: Entry[] = [];
  let cursor: string | null = null;
  do {
    const page: Answer<"plugin_catalog.list"> | Refused = await ask(client, io, "plugin_catalog.list", { source, limit: PAGE_ROWS, ...(cursor === null ? {} : { cursor }) });
    if ("refused" in page) return page;
    entries.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor !== null);
  return entries;
}

export type Sources = Readonly<Partial<Record<Source, readonly Entry[] | Refused>>>;

/** 検索の元ごとの一覧。読み終わっていない元は無い。again は、読めなかった元だけを読み直す */
export function usePluginSources(client: RouteClient<"R14">, io: ScreenIo): { sources: Sources; again: () => void } {
  const [sources, setSources] = useState<Sources>({});
  const asked = useRef(new Set<Source>());
  const online = io.online();
  const read = () => {
    for (const source of SOURCES.filter((one) => !asked.current.has(one))) {
      asked.current.add(source);
      void readSource(client, io, source).then((found) => setSources((now) => ({ ...now, [source]: found })));
    }
  };
  // つながらないまま開いたら、つながったときに読む
  useEffect(() => {
    if (online) read();
  }, [online]);
  const again = () => {
    const failed = SOURCES.filter((source) => "refused" in (sources[source] ?? {}));
    for (const source of failed) asked.current.delete(source);
    setSources((now) => Object.fromEntries(Object.entries(now).filter(([source]) => !failed.includes(source as Source))));
    read();
  };
  return { sources, again };
}

/** 同じプラグインかを見分ける鍵。GitHub は、リポジトリの名前の大文字と小文字を分けない */
export const placeKey = ({ repository, path }: Pick<Place, "repository" | "path">): string => `${repository.toLowerCase()}/${path}`;

// そのプラグインについて決まった答え。ほかの理由（呼び出しの上限・通信の失敗など）は、時間をおいて読み直せば変わる
const isSettled = (reason: string): boolean => reason === "not_found" || (PLUGIN_PROBLEMS as readonly string[]).includes(reason);

async function readFolder(client: RouteClient<"R14">, io: ScreenIo, place: Place): Promise<Folder | Refused> {
  const { repository, path, commit_sha } = place;
  const catalog = await readCatalog(client, io, { repository, path, commit_sha });
  if ("refused" in catalog) return catalog;
  return catalog.plugins.find((folder) => folder.path === path) ?? { refused: "plugin_invalid" };
}

export type PluginFolders = {
  /** placeKey ごとの、読んだ中身か、読めない理由 */
  known: Readonly<Record<string, Folder | Refused>>;
  /** 途中で止めた理由。呼び出しの上限などで、続けても読めないとき */
  stopped: string | null;
  want: (places: readonly Place[]) => void;
  again: () => void;
};

/** プラグインの中身。描くたびに want へ今要るものを渡すと、まだ読んでいないものを先頭から数件ずつ読む */
export function usePluginFolders(client: RouteClient<"R14">, io: ScreenIo): PluginFolders {
  const [known, setKnown] = useState<PluginFolders["known"]>({});
  const [stopped, setStopped] = useState<string | null>(null);
  const busy = useRef(false);
  const online = io.online();
  const want = (places: readonly Place[]) => {
    const next = places.filter((place) => known[placeKey(place)] === undefined).slice(0, FOLDERS_AT_ONCE);
    if (busy.current || stopped !== null || !online || next.length === 0) return;
    busy.current = true;
    void Promise.all(next.map(async (place) => [placeKey(place), await readFolder(client, io, place)] as const)).then((answers) => {
      busy.current = false;
      const temporary = answers.flatMap(([, answer]) => ("refused" in answer && !isSettled(answer.refused) ? [answer.refused] : []));
      setKnown((now) => ({ ...now, ...Object.fromEntries(answers.filter(([, answer]) => !("refused" in answer) || isSettled(answer.refused))) }));
      setStopped(temporary[0] ?? null);
    });
  };
  return { known, stopped, want, again: () => setStopped(null) };
}
