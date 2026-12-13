import { type ReactNode, useId, useState } from "react";
import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { Link } from "react-router";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { type NavId, routePath } from "../routes/route-table.ts";

// nested は、すぐ上のチームのプロジェクトの行
type Place = { to: string; name: string; nested?: boolean };

// 今いる場所。title は「チーム › プロジェクト」で、場所の無い画面では null。
// only は行き先がその 1 つだけのとき（個人で使う人）で、一覧を開かずに題だけを出す
export type Here = {
  title: string | null;
  only: boolean;
  // 持ち主として開いているチームの行き先。持ち主でなければ null
  team: { name: string; links: readonly { to: string; title: MessageKey; current: boolean }[] } | null;
};

// waiting_counts.get の成功の結果の item。waiting は人を待つもの（承認の依頼と問い）の数、stopped は止まったオーガナイザーの数
type WaitingCountsOp = Extract<(typeof OPERATIONS)[number], { name: "waiting_counts.get" }>;
export type FrameCounts = Extract<ResultOf<WaitingCountsOp>, { ok: true }>["item"];

export type AppFrameProps = {
  current: NavId | null;
  // 場所の一覧。読み込み中と読めないときは null で、一覧を出さない
  places: readonly Place[] | null;
  // バッジの数。読み込み中と読めないときは null で、バッジを出さない
  counts: FrameCounts | null;
  // 今のプロジェクトのスプリントの一覧。プロジェクトを選んでいなければ null
  sprintsPath: string | null;
  here: Here;
  // 場所の一覧の末尾の「チームを作る」
  createTeam?: ReactNode;
  banner?: ReactNode;
  children: ReactNode;
};

// 行き先の並びはどの幅でも同じ。下の帯・細い帯・横の帯の形は CSS だけが変える
const ITEMS: { id: NavId; path: string | null; mark: string }[] = [
  { id: "organizers", path: routePath("R2"), mark: "◎" },
  { id: "approvals", path: routePath("R16"), mark: "✓" },
  { id: "sprints", path: null, mark: "▶" },
  { id: "settings", path: routePath("R14"), mark: "⚙" },
];

export function AppFrame({ current, places, counts: frameCounts, sprintsPath, here, createTeam, banner, children }: AppFrameProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const menu = useId();
  const counts: Partial<Record<NavId, number>> =
    frameCounts === null ? {} : { organizers: frameCounts.stopped, approvals: frameCounts.waiting };

  const item = ({ id, path, mark }: (typeof ITEMS)[number]) => {
    const count = counts[id] ?? 0;
    const described = `${menu}-${id}`;
    // 名前は見える行き先の文字から取る。aria-label で上書きすると、見える数と名前が食い違う（WCAG 2.5.3）。
    // 待ちの数は説明にだけ出し、名前と読み上げの本文に重ねない
    const common = {
      "data-nav": id,
      className: "nd-nav-item",
      "aria-current": current === id ? ("page" as const) : undefined,
      "aria-describedby": count > 0 ? described : undefined,
    };
    const body = (
      <>
        <span aria-hidden="true">{mark}</span>
        <span>{t(`nav.${id}`)}</span>
        {count > 0 ? (
          <>
            <span data-count aria-hidden="true" className="nd-count">
              {count > 99 ? "99+" : count}
            </span>
            <span id={described} aria-hidden="true" className="nd-visually-hidden">
              {t("nav.waiting", { count })}
            </span>
          </>
        ) : null}
      </>
    );
    const to = id === "sprints" ? sprintsPath : path;
    return (
      <li key={id}>
        {to === null ? (
          <button type="button" {...common} onClick={() => setOpen(true)}>
            {body}
          </button>
        ) : (
          <Link to={to} {...common}>
            {body}
          </Link>
        )}
      </li>
    );
  };

  return (
    <div className="nd-frame">
      <a className="nd-skip" href="#main">
        {t("app.skipToMain")}
      </a>
      <div className="nd-place">
        {here.only ? (
          <p className="nd-place-title">{here.title}</p>
        ) : (
          <button
            type="button"
            className="nd-place-title"
            aria-label={here.title === null ? undefined : t("nav.placeNow", { place: here.title })}
            aria-expanded={open}
            aria-controls={menu}
            onClick={() => setOpen(!open)}
          >
            {here.title ?? t("nav.place")}
          </button>
        )}
        <div id={menu}>
          {open && !here.only && places !== null ? (
            <>
              {places.length === 0 ? (
                <p className="nd-note">{t("nav.noPlaces")}</p>
              ) : (
                <ul>
                  {places.map((place) => (
                    <li key={place.to} data-nested={place.nested ? "" : undefined}>
                      <Link className="nd-link-block" to={place.to} onClick={() => setOpen(false)}>
                        {place.name}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              {createTeam}
            </>
          ) : null}
        </div>
      </div>
      <nav className="nd-nav" aria-label={t("nav.label")}>
        <ul>{ITEMS.map(item)}</ul>
        {here.team === null ? null : (
          <div className="nd-nav-team">
            <p className="nd-note">{t("nav.team", { name: here.team.name })}</p>
            <ul>
              {here.team.links.map((link) => (
                <li key={link.to}>
                  <Link to={link.to} className="nd-nav-item" aria-current={link.current ? "page" : undefined}>
                    {t(link.title)}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </nav>
      <div className="nd-body">
        {banner}
        <main id="main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
