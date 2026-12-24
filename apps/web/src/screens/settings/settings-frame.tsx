import { type ReactNode, useContext, useId, useState } from "react";
import { generatePath, Link, useSearchParams } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { serviceVersion } from "../../app/service-version.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { type Attention, attentionCounts, type SettingsTab, SettingsPlaceContext } from "./attention.ts";
import { SaasAdminContext } from "../admin/saas-admin.ts";
import { includesWords } from "../frame/search-candidates.ts";
import { itemOn, itemServed } from "./served-items.ts";
import { MACHINE_ITEMS, ME_ITEMS, TEAM_ITEMS } from "./settings-index.ts";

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
} & (
  | { body: ReactNode }
  // 開かずに、行の右のリンクからほかのページへ移る項目
  | { link: { to: string; label: MessageKey } }
);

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

// 開いていない区分の項目。項目の行を持たない区分（プロジェクト・ndf設定・SaaS 管理）は、区分の名前だけで探す
const ITEMS_OF: Readonly<Record<SettingsTab, readonly { id: string; title: MessageKey }[]>> = { me: ME_ITEMS, machines: MACHINE_ITEMS, projects: [], team: TEAM_ITEMS, ndf: [], saas: [] };

/** 要対応の項目を開く URL。アカウントのメニューの一番上の 1 件も使う */
export function attentionPath(a: Attention, teamId: string | null): string {
  const query = new URLSearchParams({ item: a.item, ...(a.machineId === undefined ? {} : { machine: a.machineId }) });
  const base = a.tab === "me" ? routePath("R14") : a.tab === "machines" ? routePath("R19") : teamId === null ? routePath("R14") : generatePath(routePath("R9"), { teamId });
  // チームが無いときのチームの作成は、自分の所属チームの項目で行う
  if (a.tab === "team" && teamId === null) query.set("item", "teams");
  return `${base}?${query}`;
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
  // 項目の行にしない中身（ndf設定・プロジェクト）
  children?: ReactNode;
};

export function SettingsFrame({ tab, teamId: shown, selector, notice, items: all, children }: SettingsFrameProps) {
  const { t } = useI18n();
  const flags = useContext(FeatureFlagsContext);
  // 隠した項目は描かないので、中身の読み出しも送らない
  const items = all.filter(({ id }) => itemServed(id) && itemOn(id, flags));
  const place = useContext(SettingsPlaceContext);
  const { attention } = place;
  const teamId = shown ?? place.teamId;
  const counts = attentionCounts(attention);
  // SaaS 管理の区分は、SaaS オーナーでなければ区分があることも伝えない
  const saasOwner = useContext(SaasAdminContext) !== null;
  const service = serviceVersion();
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";
  const [search, setSearch] = useSearchParams();
  const open = search.get("item");
  const machine = search.get("machine");
  // 次の対応は、この区分の要対応の項目を先にし、無ければほかの区分の要対応を出す
  const here = items.find((item) => item.state === "action");
  const elsewhere = here === undefined ? attention.find((a) => a.tab !== tab) : undefined;
  const toggle = (id: string) => {
    setQuery("");
    setSearch(
      (before) => {
        const next = new URLSearchParams(before);
        if (open === id) next.delete("item");
        else next.set("item", id);
        return next;
      },
      { replace: true },
    );
  };
  // チームの区分は、開くチームが無ければ null
  const paths: Readonly<Record<SettingsTab, string | null>> = { me: routePath("R14"), machines: routePath("R19"), projects: place.projects ?? routePath("R27"), team: teamId === null ? null : generatePath(routePath("R9"), { teamId }), ndf: routePath("R23"), saas: routePath("R26") };

  const tabs = TABS.filter(({ tab: target }) => target !== "saas" || saasOwner);
  // 探した文に当たる区分と項目。開いている区分は、出している項目の名前と、行に出す文から探す
  const found = !searching
    ? []
    : tabs.flatMap(({ tab: target, key }) => {
        const to = paths[target];
        if (to === null) return [];
        const listed = target === tab ? items.map(({ id, title, value }) => ({ id, title, text: typeof value === "string" ? value : "" })) : ITEMS_OF[target].filter(({ id }) => itemOn(id, flags)).map((item) => ({ ...item, text: "" }));
        // 開いている区分では、選んでいるマシンを替えない
        const kept: Record<string, string> = target === tab && machine !== null ? { machine } : {};
        return [
          ...(includesWords(t(key), query) ? [{ to, name: t(key), place: "" }] : []),
          ...listed.filter(({ title, text }) => includesWords(`${t(title)}\n${text}`, query)).map(({ id, title }) => ({ to: `${to}?${new URLSearchParams({ ...kept, item: id })}`, name: t(title), place: t(key) })),
        ];
      });

  return (
    <div className="nd-settings" data-settings={tab}>
      <h1 className="nd-settings-title">{t("settings.title")}</h1>
      <input className="nd-settings-find" type="search" aria-label={t("settings.find.label")} placeholder={t("settings.find.label")} value={query} onChange={(event) => setQuery(event.target.value)} />
      <section className="nd-settings-next" aria-label={t("settings.next.title")} data-part="next">
        {here !== undefined ? (
          <>
            <p>
              <strong>{t(here.title)}</strong>
            </p>
            <Button variant="primary" onClick={() => toggle(here.id)}>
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
      <div className="nd-settings-columns">
        <nav className="nd-settings-tabs" aria-label={t("settings.tabs.label")}>
          <ul>
            {tabs.map(({ tab: target, key }) => {
              const to = paths[target];
              const count = counts[target];
              const label = (
                <>
                  {t(key)}
                  <AttentionCount count={count} at={target} />
                </>
              );
              return (
                <li key={target}>
                  {to === null ? (
                    <Link to={`${routePath("R14")}?item=teams`} data-tab={target}>
                      {label}
                    </Link>
                  ) : (
                    <Link to={to} aria-current={target === tab ? "page" : undefined} data-tab={target} onClick={() => setQuery("")}>
                      {label}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        </nav>
        <div>
          {searching ? (
            <div role="status" data-part="settings-found">
              {found.length === 0 ? <p className="nd-note">{t("settings.find.none")}</p> : null}
              <ul className="nd-settings-items">
                {found.map(({ to, name, place: of }) => (
                  <li key={to}>
                    <Link className="nd-settings-head" to={to} onClick={() => setQuery("")}>
                      <span className="nd-settings-name">
                        <strong>{name}</strong>
                        {of === "" ? null : <small className="nd-note">{of}</small>}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {/* 探している間も、入力の途中の値を失わないよう描いたまま隠す */}
          <div hidden={searching}>
            {selector}
            {notice}
            {items.length === 0 ? null : (
              <ul className="nd-settings-items">
                {items.map((item) => (
                  <ItemRow key={item.id} item={item} open={open === item.id} onToggle={() => toggle(item.id)} />
                ))}
              </ul>
            )}
            {children}
          </div>
        </div>
      </div>
      {service === null ? null : (
        <p className="nd-note" data-part="service-version">
          {t("settings.serviceVersion", service)}
        </p>
      )}
    </div>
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
  return (
    <li {...row}>
      <button type="button" className="nd-settings-head" aria-expanded={open} aria-controls={body} onClick={onToggle}>
        {head}
        {item.state === null ? null : <small data-part="item-state">{t(STATE_KEYS[item.state])}</small>}
      </button>
      {/* 閉じた項目も描いておき、中の読み出しが行の状態と値を返せるようにする */}
      <div id={body} className="nd-settings-body" hidden={!open}>
        {item.body}
      </div>
    </li>
  );
}
