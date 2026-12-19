import { type ReactNode, useEffect, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { DetailList } from "../../ui/detail-list.tsx";
import { RefText } from "../../ui/github-ref.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { EditorFileButton, fileRefOf } from "../local/editor-open.tsx";
import type { Approval } from "./approval-material.tsx";

// `ndf ask` の質問の、カードの中身と判断資料（docs/nd-factory/detail/decisions.md の「質問を会話の中で受ける」）。
// 判断資料は概要・選択肢の比較・根拠の 3 つのタブで、どのタブと根拠を開くかは URL の値（tab・ev）で決める。
// 会話のカードの文中のリンクからも、判断資料の中のリンクからも、同じ値で根拠の該当する行を開く

export type Ask = NonNullable<NonNullable<Approval["material"]>["ask"]>;
type Tab = "overview" | "compare" | "evidence";
const TABS: readonly Tab[] = ["overview", "compare", "evidence"];

/** 根拠を開く URL の後ろの値を作る。index は根拠の位置 */
type EvidenceHref = (index: number) => string;

/** 判断資料の中で根拠を開く URL の後ろの値。ほかの値（パネルの種類など）は残す */
const evidenceSearch = (search: string, index: number): string => {
  const params = new URLSearchParams(search);
  params.set("tab", "evidence");
  params.set("ev", String(index));
  return `?${params}`;
};

/**
 * 文の中の根拠の場所（`src/a.ts:10-12`・`acme/api#34` など）を、根拠を開くリンクにする。長い場所から先に当てる。
 * 根拠に無い PR と Issue の参照は、GitHub へのリンクにする（#1153）
 */
function Linked({ text, ask, hrefOf }: { text: string; ask: Ask; hrefOf: EvidenceHref }) {
  const refs = ask.evidence.map((e, index) => ({ ref: e.ref, index })).sort((a, b) => b.ref.length - a.ref.length);
  const parts: ReactNode[] = [];
  let rest = text;
  let key = 0;
  while (rest !== "") {
    let hit: { at: number; ref: string; index: number } | null = null;
    for (const { ref, index } of refs) {
      const at = rest.indexOf(ref);
      if (at >= 0 && (hit === null || at < hit.at)) hit = { at, ref, index };
    }
    if (hit === null) {
      parts.push(<RefText key={key} text={rest} />);
      break;
    }
    if (hit.at > 0) parts.push(<RefText key={key++} text={rest.slice(0, hit.at)} />);
    parts.push(
      <Link key={key++} className="nd-inline" to={{ search: hrefOf(hit.index) }} data-evidence-link={hit.index}>
        {hit.ref}
      </Link>,
    );
    rest = rest.slice(hit.at + hit.ref.length);
  }
  return <>{parts}</>;
}

/** 選択肢と、選ぶと変わること。推奨には印を付ける */
function Options({ ask, hrefOf }: { ask: Ask; hrefOf: EvidenceHref }) {
  return (
    <ul data-part="ask-options">
      {ask.options.map((option) => (
        <li key={option.label} data-option={option.label}>
          <strong>{option.label}</strong>
          {option.label === ask.recommendation.option ? (
            <>
              {" "}
              <StatusBadge tone="done" labelKey="local.ask.recommended" />
            </>
          ) : null}
          <p>
            <Linked text={option.changes} ask={ask} hrefOf={hrefOf} />
          </p>
        </li>
      ))}
    </ul>
  );
}

/** 質問のカードの中身。カードだけで選べるよう、何を決めるか・なぜ聞くか・選択肢ごとに変わること・推奨とその理由を出す */
function AskFacts({ ask, hrefOf }: { ask: Ask; hrefOf: EvidenceHref }) {
  const { t } = useI18n();
  return (
    <div data-part="ask-facts">
      <DetailList
        items={[
          { name: t("local.ask.decide"), value: ask.question },
          { name: t("local.ask.blocked"), value: <Linked text={ask.blocked} ask={ask} hrefOf={hrefOf} /> },
        ]}
      />
      <h4>{t("local.ask.findings")}</h4>
      <ul>
        {ask.findings.map((finding, index) => (
          <li key={index}>
            <Linked text={finding} ask={ask} hrefOf={hrefOf} />
          </li>
        ))}
      </ul>
      <h4>{t("local.ask.options")}</h4>
      <Options ask={ask} hrefOf={hrefOf} />
      <p data-part="ask-recommendation">
        <strong>{t("local.ask.recommendation", { option: ask.recommendation.option })}</strong> <Linked text={ask.recommendation.reason} ask={ask} hrefOf={hrefOf} />
      </p>
    </div>
  );
}

function Overview({ ask, hrefOf }: { ask: Ask; hrefOf: EvidenceHref }) {
  const { t } = useI18n();
  const told = (text: string | null): ReactNode => (text === null ? <span className="nd-note">{t("local.ask.notTold")}</span> : <Linked text={text} ask={ask} hrefOf={hrefOf} />);
  return (
    <>
      <AskFacts ask={ask} hrefOf={hrefOf} />
      <DetailList
        items={[
          { name: t("local.ask.reason"), value: <Linked text={ask.recommendation.reason} ask={ask} hrefOf={hrefOf} /> },
          { name: t("local.ask.changesIf"), value: told(ask.changes_if) },
          { name: t("local.ask.reversible"), value: told(ask.reversible) },
        ]}
      />
    </>
  );
}

/** 選択肢を同じ観点で並べる。見本があれば出す */
function Compare({ ask, hrefOf }: { ask: Ask; hrefOf: EvidenceHref }) {
  const { t } = useI18n();
  const aspects = [...new Set(ask.options.flatMap((o) => o.compare.map((c) => c.name)))];
  return (
    <>
      <div className="nd-ask-compare">
        <table data-part="ask-compare">
          <thead>
            <tr>
              <th scope="col">{t("local.ask.compare")}</th>
              {ask.options.map((o) => (
                <th key={o.label} scope="col">
                  {o.label}
                  {o.label === ask.recommendation.option ? ` (${t("local.ask.recommended")})` : ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">{t("local.ask.changes")}</th>
              {ask.options.map((o) => (
                <td key={o.label}>
                  <Linked text={o.changes} ask={ask} hrefOf={hrefOf} />
                </td>
              ))}
            </tr>
            {aspects.map((name) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                {ask.options.map((o) => (
                  <td key={o.label}>{o.compare.find((c) => c.name === name)?.value ?? <span className="nd-note">{t("local.ask.notTold")}</span>}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {ask.options.map((o) =>
        o.sample === null ? null : (
          <section key={o.label} data-sample={o.label}>
            <h4>
              {t("local.ask.sample")}: {o.label}
            </h4>
            <div className="nd-scroll nd-code nd-excerpt">
              <pre>{o.sample}</pre>
            </div>
          </section>
        ),
      )}
    </>
  );
}

/** 根拠の抜粋と、GitHub で開くリンク。chosen の根拠へ移ってフォーカスを置く。取り次ぎの資料（relay-material.tsx）の材料も同じ形で出す */
export function Evidence({ evidence, chosen }: { evidence: Ask["evidence"]; chosen: number | null }) {
  const { t } = useI18n();
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (chosen === null) return;
    const item = list.current?.querySelector<HTMLElement>(`[data-evidence="${chosen}"]`);
    item?.scrollIntoView?.({ block: "nearest" });
    item?.focus({ preventScroll: true });
  }, [chosen]);
  return (
    <ol ref={list} data-part="ask-evidence">
      {evidence.map((e, index) => (
        <li key={index} data-evidence={index} tabIndex={-1} aria-current={chosen === index ? "true" : undefined}>
          <p>
            <StatusBadge tone="neutral" labelKey={`local.ask.evidenceKinds.${e.kind}`} />{" "}
            <EditorFileButton target={e.kind === "file" ? fileRefOf(e.ref) : null}>
              <code>{e.ref}</code>
            </EditorFileButton>
            {e.url === null ? null : (
              <>
                {" "}
                <a className="nd-inline" href={e.url} target="_blank" rel="noopener noreferrer">
                  {t("local.ask.openGithub")}
                </a>
              </>
            )}
          </p>
          {e.note === null ? null : <p>{e.note}</p>}
          {e.command === null ? null : <p className="nd-note">{t("local.ask.command", { command: e.command })}</p>}
          <div className="nd-scroll nd-code nd-excerpt">
            <pre>{e.excerpt}</pre>
          </div>
          {e.clipped ? <p className="nd-note">{t("local.ask.clipped")}</p> : null}
          {e.redacted ? <p className="nd-note">{t("local.ask.redacted")}</p> : null}
        </li>
      ))}
    </ol>
  );
}

/** 判断資料。タブと開く根拠は URL の値で決める */
export function AskMaterial({ ask }: { ask: Ask }) {
  const { t } = useI18n();
  const { search } = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);
  const tab = TABS.find((name) => name === params.get("tab")) ?? "overview";
  const ev = Number(params.get("ev"));
  const chosen = tab === "evidence" && params.get("ev") !== null && Number.isInteger(ev) && ev >= 0 && ev < ask.evidence.length ? ev : null;
  const hrefOf: EvidenceHref = (index) => evidenceSearch(search, index);
  const tabSearch = (name: Tab): string => {
    const next = new URLSearchParams(search);
    next.set("tab", name);
    next.delete("ev");
    return `?${next}`;
  };
  return (
    <>
      <div className="nd-modes nd-tabs" role="group" aria-label={t("local.ask.tabs.label")}>
        {TABS.map((name) => (
          <button key={name} type="button" aria-pressed={name === tab} onClick={() => void navigate({ search: tabSearch(name) }, { replace: true })}>
            {name === "evidence" ? `${t("local.ask.tabs.evidence")} ${ask.evidence.length}` : t(`local.ask.tabs.${name}`)}
          </button>
        ))}
      </div>
      <div data-tab={tab}>
        {tab === "overview" ? <Overview ask={ask} hrefOf={hrefOf} /> : tab === "compare" ? <Compare ask={ask} hrefOf={hrefOf} /> : <Evidence evidence={ask.evidence} chosen={chosen} />}
      </div>
    </>
  );
}
