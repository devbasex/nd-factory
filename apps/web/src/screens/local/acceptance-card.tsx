import { useContext, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { talkDetailOf } from "../frame/dock-places.ts";
import { PanelDockContext } from "../frame/panel-dock.ts";
import { SearchLink, usePlace } from "../shared/place.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { type AcceptanceList, type AcceptancePlace, type AcceptanceTest, type AcceptanceWait, listedTests, PLACES } from "./acceptance-view.ts";
import { samePanel, withPanel } from "./side-panel.tsx";

// 進捗のパネルの「受け入れテスト」のカードと、「マージ後の確認」の行に添える文（#2522。docs/nd-factory/human-checks.md の「進捗のカード」）

/** 初めに出す件数。何十件あっても、下のカードを押し下げない */
const FIRST_COUNT = 5;

/** カード。開いて始め、出すテストが無ければ出さない。search は進捗の、opened は最後に見た中身の、URL の後ろの値 */
export function AcceptanceCard({ lists, search, opened }: { lists: readonly AcceptanceList[]; search: string; opened: string }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const [place, setPlace] = useState<AcceptancePlace | "">("");
  const tests = listedTests(lists);
  const rests = lists.filter(({ rest }) => rest > 0);
  const total = rests.reduce((sum, { rest }) => sum + rest, tests.length);
  const waitings = lists.filter(({ waiting_rest }) => waiting_rest !== undefined);
  const unlisted = lists.reduce((sum, { repositories_rest = 0 }) => sum + repositories_rest, 0);
  if (total + waitings.length + unlisted === 0) return null;
  const countOf = (one: AcceptancePlace): number => tests.filter(({ environment }) => environment.place === one).length;
  // 絞った場所のテストが無くなっても、選んだ場所は残して 0 件と出す
  const places = PLACES.filter((one) => one === place || countOf(one) > 0);
  const shown = all ? tests.filter(({ environment }) => place === "" || environment.place === place) : tests.slice(0, FIRST_COUNT);
  const isMixed = lists.filter((list) => list.rest > 0 || list.tests.length > 0).length > 1;
  const label = t("local.queue.acceptance.card");
  return (
    <section className="nd-queue-card" data-card="acceptance" aria-label={label}>
      <details open>
        <summary>
          <span data-part="card-name">
            {label} <span className="nd-note">{total}</span>
          </span>
        </summary>
        {all ? (
          <div className="nd-acceptance-filter" data-part="acceptance-filter">
            <SelectField
              label={t("local.queue.acceptance.place")}
              value={place}
              options={[{ value: "", label: t("local.queue.acceptance.allPlaces", { count: tests.length }) }, ...places.map((one) => ({ value: one, label: t("local.queue.acceptance.placeCount", { place: t(`local.queue.acceptance.places.${one}`), count: countOf(one) }) }))]}
              onChange={(value) => setPlace(PLACES.find((one) => one === value) ?? "")}
            />
          </div>
        ) : null}
        <ul className="nd-local-rows">
          {shown.map((test) => (
            <AcceptanceRow key={`${test.github}/${test.test_id}`} test={test} isMixed={isMixed} search={search} opened={opened} />
          ))}
          {all && shown.length === 0 ? <li className="nd-note nd-queue-more">{t("local.queue.acceptance.emptyPlace")}</li> : null}
          {all
            ? rests.map(({ github, rest, url }) => (
                <li key={github} className="nd-note nd-queue-more" data-part="acceptance-rest">
                  {t("local.queue.acceptance.rest", { repo: github, count: rest })}{" "}
                  <a className="nd-inline" href={url} target="_blank" rel="noopener noreferrer">
                    {t("local.queue.acceptance.readAll", { repo: github })}
                  </a>
                </li>
              ))
            : null}
        </ul>
        {!all && total > shown.length ? (
          <div className="nd-acceptance-more">
            <Button onClick={() => setAll(true)} data-control="acceptance-more">
              {t("local.queue.acceptance.more", { count: total - shown.length })}
            </Button>
          </div>
        ) : null}
        {waitings.map(({ github, waiting_rest, url }) => (
          <RemainingNote
            key={github}
            remaining={waiting_rest}
            all={
              <>
                {t("local.queue.acceptance.waitingRest", { repo: github })}{" "}
                <a className="nd-inline" href={url} target="_blank" rel="noopener noreferrer">
                  {t("local.queue.acceptance.readAll", { repo: github })}
                </a>
              </>
            }
          />
        ))}
        <RemainingNote remaining={unlisted} all={t("local.queue.acceptance.repositoriesRest")} />
      </details>
    </section>
  );
}

/** 1 件。押すと詳細を開き、Issue の番号だけは GitHub を開く。リポジトリは、2 つ以上が混ざるときだけ番号に添える */
function AcceptanceRow({ test, isMixed, search, opened }: { test: AcceptanceTest; isMixed: boolean; search: string; opened: string }) {
  const { t } = useI18n();
  const { state } = test;
  const dock = useContext(PanelDockContext);
  const { pathname } = usePlace();
  const to = withPanel(search, { panel: "test", repo: test.github, item: test.test_id });
  const current = samePanel(to, opened);
  // 行をダブルクリックしたら、詳細のタブを固定する（進捗のほかの行と同じ）
  const pin = () => {
    const id = talkDetailOf({ pathname, search: to });
    if (id !== null) dock?.pinPanel(id);
  };
  return (
    <li className="nd-acceptance-row" data-test={`${test.github}/${test.test_id}`} data-state={state ?? "ready"} data-current={current ? "true" : undefined}>
      <span className="nd-queue-tag" data-part="acceptance-label">
        {t(state === null ? `local.queue.acceptance.places.${test.environment.place}` : `local.queue.acceptance.state.${state}`)}
      </span>
      <a className="nd-inline" data-part="acceptance-issue" href={test.url} target="_blank" rel="noopener noreferrer">
        {isMixed ? `${test.github}#${test.issue}` : `#${test.issue}`}
      </a>
      <SearchLink className="nd-acceptance-open" data-part="acceptance-check" search={to} onDoubleClick={pin} aria-current={current ? "true" : undefined}>
        {test.check}
        {test.truncated.includes("check") ? <span className="nd-note" data-part="acceptance-cut">{t("local.queue.acceptance.cut")}</span> : null}
      </SearchLink>
    </li>
  );
}

/** 「マージ後の確認」の行の下に添える、待っているものと「このあと受け入れテスト」 */
export function AcceptanceWaitText({ wait }: { wait: AcceptanceWait }) {
  const { t } = useI18n();
  return (
    <p className="nd-note nd-run-label-text" data-part="acceptance-wait" data-wait={wait.for}>
      {[t(`local.queue.acceptance.wait.${wait.for}`), wait.note, wait.next ? t("local.queue.acceptance.next") : null].filter((part) => part !== null).join(" ・ ")}
    </p>
  );
}
