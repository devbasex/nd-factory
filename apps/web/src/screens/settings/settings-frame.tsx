import { displayVersion } from "@nd-factory/contracts/version";
import { type ReactNode, useContext, useId, useState } from "react";
import { generatePath, Link, useLocation, useSearchParams } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { serviceVersion } from "../../app/service-version.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { DetailList } from "../../ui/detail-list.tsx";
import { type Attention, attentionCounts, type SettingsPlace, type SettingsTab, SettingsPlaceContext } from "./attention.ts";
import { SaasAdminContext } from "../admin/saas-admin.ts";
import { includesWords } from "../frame/search-candidates.ts";
import { itemOn, itemServed } from "./served-items.ts";
import { MACHINE_ITEMS, ME_ITEMS, mergedTitle, TEAM_ITEMS } from "./settings-index.ts";

// 設定の区分（アカウント・自分のマシン・プロジェクト・チーム・ndf設定と、SaaS オーナーにだけ出す SaaS 管理）の共通の枠。探す欄・次にする対応・区分・項目の行を出す（web-settings.md の「設定」）。
// 項目の行は、状態（設定済み・未設定・要対応）と今の値を出し、押すとその場で開く。開いた項目は ?item= に載せ、
// 「対応する」と通知からも同じ項目を開けるようにする

/** 項目の状態。done は設定済み、unset は無くても動く項目の未設定（数えない）、action は要対応。分からなければ null */
export type ItemState = "done" | "unset" | "action";

export type SettingsItem = {
  // ?item= の値
  id: string;
  title: MessageKey;
  state: ItemState | null;
  // 行に出す今の値。分からなければ null
  value: ReactNode;
  // 行の右に置く、よくする操作のボタン
  quick?: ReactNode;
  // 開かずに、行のすぐ下に出す中身（候補の一覧・変えた結果）。無ければ null
  below?: ReactNode;
  // 1 つの項目の中で切り替える表示。id は ?item= の値で、どれでもこの項目が開く。行を押すと先頭を開く。切り替えるボタンは body が持つ
  views?: readonly [ItemView, ...ItemView[]];
  // 続いて並ぶ同じ名前の項目をまとめる見出し
  group?: MessageKey;
} & (
  | { body: ReactNode }
  // 開かずに、行の右のリンクからほかのページへ移る項目
  | { link: { to: string; label: MessageKey } }
);

export type ItemView = { id: string; title: MessageKey };

const viewsOf = (item: SettingsItem): readonly [ItemView, ...ItemView[]] => item.views ?? [item];

/** 続いて並ぶ、同じまとまりの項目。まとまりの無い項目は 1 つずつ分ける */
function groupsOf(items: readonly SettingsItem[]): readonly { title: MessageKey | undefined; items: SettingsItem[] }[] {
  const groups: { title: MessageKey | undefined; items: SettingsItem[] }[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last !== undefined && last.title !== undefined && last.title === item.group) last.items.push(item);
    else groups.push({ title: item.group, items: [item] });
  }
  return groups;
}

/** 件数で決まる項目の、状態と今の値。0 件なら未設定で none を、分からなければどちらも出さない */
export function countItem(count: number | null, none: string, some: (count: number) => string): Pick<SettingsItem, "state" | "value"> {
  if (count === null) return { state: null, value: null };
  return count === 0 ? { state: "unset", value: none } : { state: "done", value: some(count) };
}

const STATE_KEYS: Record<ItemState, MessageKey> = { done: "settings.states.done", unset: "settings.states.unset", action: "settings.states.action" };
const STATE_MARKS: Record<ItemState, string> = { done: "✓", unset: "○", action: "!" };

const TABS: readonly { tab: SettingsTab; key: MessageKey }[] = [
  { tab: "me", key: "settings.tabs.me" },
  { tab: "machines", key: "settings.tabs.machines" },
  { tab: "projects", key: "settings.tabs.projects" },
  { tab: "team", key: "settings.tabs.team" },
  { tab: "ndf", key: "settings.tabs.ndf" },
  { tab: "saas", key: "settings.tabs.saas" },
];

// 開いていない区分の項目。項目の行を持たない区分（ndf設定・SaaS 管理）と、どれの項目かが決まらない区分（プロジェクト）は、区分の名前だけで探す
const ITEMS_OF: Readonly<Record<SettingsTab, readonly { id: string; title: MessageKey }[]>> = { me: ME_ITEMS, machines: MACHINE_ITEMS, projects: [], team: TEAM_ITEMS, ndf: [], saas: [] };

/** 要対応の項目を開く URL。アカウントのメニューの一番上の 1 件も使う */
export function attentionPath(a: Attention, teamId: string | null): string {
  const query = new URLSearchParams({ item: a.item, ...(a.machineId === undefined ? {} : { machine: a.machineId }) });
  const base = a.tab === "me" ? routePath("R14") : a.tab === "machines" ? routePath("R19") : teamId === null ? routePath("R14") : generatePath(routePath("R9"), { teamId });
  // チームが無いときのチームの作成は、自分の所属チームの項目で行う
  if (a.tab === "team" && teamId === null) query.set("item", "teams");
  return `${base}?${query}`;
}

/** 開いている項目（?item=）と、開く項目の入れ替え（null は閉じる）。keepState は、一覧から開いたページで、戻り先を見分ける履歴の state を残すとき */
export function useOpenItem(keepState = false): { open: string | null; show: (id: string | null) => void } {
  const [search, setSearch] = useSearchParams();
  const state: unknown = useLocation().state;
  const show = (id: string | null) =>
    setSearch(
      (before) => {
        const next = new URLSearchParams(before);
        if (id === null) next.delete("item");
        else next.set("item", id);
        // 項目の中で開いていたページ（プラグインの追加）は、次に開く項目へ持ち越さない
        next.delete("add");
        return next;
      },
      { replace: true, ...(keepState ? { state } : {}) },
    );
  return { open: search.get("item"), show };
}

export type SettingsFrameProps = {
  tab: SettingsTab;
  // チームの区分で開くチーム。無ければ枠が決めたチーム
  teamId?: string;
  // 区分の中の選択（設定するマシン・チーム）
  selector?: ReactNode;
  // 項目より上に出す知らせ（メンバーへの「変えられるのはオーナーだけ」など）
  notice?: ReactNode;
  items: readonly SettingsItem[];
  // 一覧から開いた 1 つのもの（プロジェクト）の設定か。足りないものは、ページが自分の欄に 1 つずつ出すので、次に必要な対応には重ねない
  detail?: boolean;
  // 項目の行にしない中身（ndf設定・プロジェクトの一覧・読めないときの表示）
  children?: ReactNode;
};

type Paths = Readonly<Record<SettingsTab, string | null>>;
type Tabs = typeof TABS;
type Found = { to: string; name: string; place: string };

/** 開いている区分で探す項目。出している項目の名前と、行に出す文から探す。中で切り替える項目は、表示ごとに、まとめた名前からも探す */
const listedHere = (items: readonly SettingsItem[], t: I18n["t"]) =>
  items.flatMap((item) => viewsOf(item).map(({ id, title }) => ({ id, title, text: item.views === undefined ? (typeof item.value === "string" ? item.value : "") : t(item.title) })));

/** 開いていない区分で探す項目 */
const listedIn = (target: SettingsTab, flags: ReadonlyMap<string, boolean>, t: I18n["t"]) =>
  ITEMS_OF[target]
    .filter(({ id }) => itemOn(id, flags))
    .map(({ id, title }) => {
      const merged = target === "me" ? mergedTitle(id, flags) : null;
      return { id, title, text: merged === null ? "" : t(merged) };
    });

type Search = { query: string; tab: SettingsTab; tabs: Tabs; paths: Paths; items: readonly SettingsItem[]; flags: ReadonlyMap<string, boolean>; machine: string | null; t: I18n["t"] };

/** 探した文に当たる区分と項目。名前に当たるものを、添えた文だけに当たるものより先に出す */
function findSettings({ query, tab, tabs, paths, items, flags, machine, t }: Search): Found[] {
  return tabs.flatMap(({ tab: target, key }) => {
    const to = paths[target];
    if (to === null) return [];
    const hits = (target === tab ? listedHere(items, t) : listedIn(target, flags, t)).filter(({ title, text }) => includesWords(`${t(title)}\n${text}`, query));
    const named = hits.filter(({ title }) => includesWords(t(title), query));
    // 開いている区分では、選んでいるマシンを替えない
    const kept: Record<string, string> = target === tab && machine !== null ? { machine } : {};
    return [
      ...(includesWords(t(key), query) ? [{ to, name: t(key), place: "" }] : []),
      ...[...named, ...hits.filter((hit) => !named.includes(hit))].map(({ id, title }) => ({ to: `${to}?${new URLSearchParams({ ...kept, item: id })}`, name: t(title), place: t(key) })),
    ];
  });
}

export function SettingsFrame({ tab, teamId: shown, selector, notice, items: all, detail = false, children }: SettingsFrameProps) {
  const { t } = useI18n();
  const flags = useContext(FeatureFlagsContext);
  // 隠した項目は描かないので、中身の読み出しも送らない
  const items = all.filter(({ id }) => itemServed(id) && itemOn(id, flags));
  const place = useContext(SettingsPlaceContext);
  const { attention } = place;
  const teamId = shown ?? place.teamId;
  // SaaS 管理の区分は、SaaS オーナーでなければ区分があることも伝えない
  const saasOwner = useContext(SaasAdminContext) !== null;
  const [query, setQuery] = useState("");
  const clearQuery = () => setQuery("");
  const searching = query.trim() !== "";
  const machine = useSearchParams()[0].get("machine");
  const { open, show } = useOpenItem(detail);
  // 次の対応は、この区分の要対応の項目を先にし、無ければほかの区分の要対応を出す
  const here = detail ? undefined : items.find((item) => item.state === "action");
  const elsewhere = here === undefined ? attention.find((a) => a.tab !== tab) : undefined;
  // 足りないものの欄のあるページで、ほかの区分にも対応が無ければ、「対応が必要な設定はありません」とは言わない
  const quiet = detail && items.length > 0 && elsewhere === undefined;
  const isOpen = (item: SettingsItem) => viewsOf(item).some(({ id }) => id === open);
  const toggle = (item: SettingsItem) => {
    clearQuery();
    show(isOpen(item) ? null : viewsOf(item)[0].id);
  };
  // チームの区分は、開くチームが無ければ null
  const paths: Paths = { me: routePath("R14"), machines: routePath("R19"), projects: place.projects ?? routePath("R27"), team: teamId === null ? null : generatePath(routePath("R9"), { teamId }), ndf: routePath("R23"), saas: routePath("R26") };
  const tabs = TABS.filter(({ tab: target }) => target !== "saas" || saasOwner);

  return (
    <div className="nd-settings" data-settings={tab}>
      <h1 className="nd-settings-title">{t("settings.title")}</h1>
      <input className="nd-settings-find" type="search" aria-label={t("settings.find.label")} placeholder={t("settings.find.label")} value={query} onChange={(event) => setQuery(event.target.value)} />
      {quiet ? null : <NextAttention here={here} elsewhere={elsewhere} teamId={teamId} onAct={toggle} />}
      <div className="nd-settings-columns">
        <SettingsTabs tab={tab} tabs={tabs} paths={paths} attention={attention} onMove={clearQuery} />
        <div>
          {searching ? (
            <FoundSettings>
              {findSettings({ query, tab, tabs, paths, items, flags, machine, t }).map((found) => (
                <FoundRow key={found.to} found={found} onMove={clearQuery} />
              ))}
            </FoundSettings>
          ) : null}
          {/* 探している間も、入力の途中の値を失わないよう描いたまま隠す */}
          <div hidden={searching}>
            {selector}
            {notice}
            {items.length === 0 ? null : (
              <ul className="nd-settings-items">
                {groupsOf(items).map(({ title, items: rows }) => {
                  const shown = rows.map((item) => <ItemRow key={item.id} item={item} open={isOpen(item)} onToggle={() => toggle(item)} />);
                  return title === undefined ? shown : <ItemGroup key={title} title={title}>{shown}</ItemGroup>;
                })}
              </ul>
            )}
            {children}
          </div>
        </div>
      </div>
      <Versions machines={place.machines ?? []} />
    </div>
  );
}

/** 次に必要な対応。この区分の項目（here）はその場で開き、ほかの区分のもの（elsewhere）はその項目へ移る */
function NextAttention({ here, elsewhere, teamId, onAct }: { here: SettingsItem | undefined; elsewhere: Attention | undefined; teamId: string | null; onAct: (item: SettingsItem) => void }) {
  const { t } = useI18n();
  return (
    <section className="nd-settings-next" aria-label={t("settings.next.title")} data-part="next">
      {here !== undefined ? (
        <>
          <p>
            <strong>{t(here.title)}</strong>
          </p>
          <Button variant="primary" onClick={() => onAct(here)}>
            {t("settings.next.act")}
          </Button>
        </>
      ) : elsewhere !== undefined ? (
        <>
          <p>
            <strong>{t(elsewhere.key)}</strong>
          </p>
          <Link className="nd-button" data-variant="primary" to={attentionPath(elsewhere, teamId)}>
            {t("settings.next.act")}
          </Link>
        </>
      ) : (
        <p className="nd-note">{t("settings.next.none")}</p>
      )}
    </section>
  );
}

/** 区分の並びと、区分ごとの要対応の件数 */
function SettingsTabs({ tab, tabs, paths, attention, onMove }: { tab: SettingsTab; tabs: Tabs; paths: Paths; attention: readonly Attention[]; onMove: () => void }) {
  const { t } = useI18n();
  const counts = attentionCounts(attention);
  return (
    <nav className="nd-settings-tabs" aria-label={t("settings.tabs.label")}>
      <ul>
        {tabs.map(({ tab: target, key }) => {
          const to = paths[target];
          const label = (
            <>
              {t(key)}
              <AttentionCount count={counts[target]} at={target} />
            </>
          );
          return (
            <li key={target}>
              {to === null ? (
                <Link to={`${routePath("R14")}?item=teams`} data-tab={target}>
                  {label}
                </Link>
              ) : (
                <Link to={to} aria-current={target === tab ? "page" : undefined} data-tab={target} onClick={onMove}>
                  {label}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** 探した結果の欄。中身は当たったものの行で、無ければその旨を出す */
function FoundSettings({ children }: { children: readonly ReactNode[] }) {
  const { t } = useI18n();
  return (
    <div role="status" data-part="settings-found">
      {children.length === 0 ? <p className="nd-note">{t("settings.find.none")}</p> : null}
      <ul className="nd-settings-items">{children}</ul>
    </div>
  );
}

function FoundRow({ found: { to, name, place }, onMove }: { found: Found; onMove: () => void }) {
  return (
    <li>
      <Link className="nd-settings-head" to={to} onClick={onMove}>
        <span className="nd-settings-name">
          <strong>{name}</strong>
          {place === "" ? null : <small className="nd-note">{place}</small>}
        </span>
      </Link>
    </li>
  );
}

// 見せる番号は nd-factory の 1 つだけにし、部品の番号は「部品のバージョン」を開いたときだけ出す（release-channels.md の「目指す形」）。
// NDF のバージョンは会話ごとの値なので、ここでなく会話の状態の「詳しく」に出す
function Versions({ machines }: { machines: NonNullable<SettingsPlace["machines"]> }) {
  const { t } = useI18n();
  const service = serviceVersion();
  const parts = [
    ...(service === null || service.commit === "" ? [] : [{ name: t("settings.parts.service"), value: t("settings.parts.commit", { commit: service.commit }) }]),
    ...machines.flatMap(({ name, runtime_version: version }) => (version === null ? [] : [{ name: t("settings.parts.runtime", { machine: name }), value: displayVersion(version) }])),
  ];
  return (
    <>
      {service === null ? null : (
        <p className="nd-note" data-part="service-version">
          {t("settings.serviceVersion", { version: service.version })}
        </p>
      )}
      {parts.length === 0 ? null : (
        <details data-part="part-versions">
          <summary>{t("settings.parts.title")}</summary>
          <DetailList items={parts} />
        </details>
      )}
    </>
  );
}

/** 要対応の件数。0 のときは出さない。数は読み上げで「要対応 n 件」と読む */
export function AttentionCount({ count, at }: { count: number; at: string }) {
  const { t } = useI18n();
  if (count === 0) return null;
  return (
    <>
      <span className="nd-count" data-count={at} aria-hidden="true">
        {count}
      </span>
      <span className="nd-visually-hidden">{t("settings.attentionCount", { count })}</span>
    </>
  );
}

/** まとまりの見出しと項目。見出しは 2 つ以上あるときだけ出す。トグルの値が後から届いて増えても中身を作り直さないよう、1 つでも同じ形で描く */
function ItemGroup({ title, children }: { title: MessageKey; children: readonly ReactNode[] }) {
  const { t } = useI18n();
  return (
    <li className="nd-settings-group" data-part="item-group">
      {children.length < 2 ? null : <h2>{t(title)}</h2>}
      <ul className="nd-settings-items">{children}</ul>
    </li>
  );
}

function ItemRow({ item, open, onToggle }: { item: SettingsItem; open: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const body = useId();
  const head = (
    <>
      <span className="nd-settings-mark" aria-hidden="true">
        {item.state === null ? "" : STATE_MARKS[item.state]}
      </span>
      <span className="nd-settings-name">
        <strong>{t(item.title)}</strong>
        {item.value === null ? null : <small className="nd-note">{item.value}</small>}
      </span>
    </>
  );
  const row = { className: "nd-settings-item", "data-item": item.id, "data-item-state": item.state ?? "unknown" };
  if ("link" in item) {
    return (
      <li {...row}>
        <div className="nd-settings-head">
          {head}
          <Link className="nd-link-block" to={item.link.to}>
            {t(item.link.label)}
          </Link>
        </div>
      </li>
    );
  }
  const toggle = (
    <button type="button" className="nd-settings-head" aria-expanded={open} aria-controls={body} onClick={onToggle}>
      {head}
      {item.state === null ? null : <small data-part="item-state">{t(STATE_KEYS[item.state])}</small>}
    </button>
  );
  return (
    <li {...row}>
      {item.quick == null ? (
        toggle
      ) : (
        <div className="nd-settings-quick">
          {toggle}
          <span data-part="quick">{item.quick}</span>
        </div>
      )}
      {item.below == null ? null : (
        <div className="nd-settings-below" data-part="below">
          {item.below}
        </div>
      )}
      {/* 閉じた項目も描いておき、中の読み出しが行の状態と値を返せるようにする */}
      <div id={body} className="nd-settings-body" hidden={!open}>
        {item.body}
      </div>
    </li>
  );
}
