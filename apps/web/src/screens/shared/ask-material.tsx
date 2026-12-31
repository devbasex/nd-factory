import { type ReactNode, useContext, useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { DetailList } from "../../ui/detail-list.tsx";
import { RefRepoContext } from "../../ui/github-ref.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { UrlText, urlParts } from "../../ui/url-text.tsx";
import { EditorFileButton, fileRefOf } from "../local/editor-open.tsx";
import type { Approval } from "./approval-material.tsx";
import { ExcerptBody, isMarkdownEvidence } from "./document-content.tsx";
import { appPathOf, MaterialLink, openableUrl, refHref } from "./material-link.tsx";
import { SearchLink, usePlace } from "./place.tsx";

// `ndf ask` の質問の判断資料（docs/nd-factory/detail/decisions.md の「質問を会話の中で受ける」）。決めること・推奨・選択肢・読む資料は、
// 先に出す 5 つの並び（decision-outline.tsx、#1488）が持つ。判断資料は概要・選択肢の比較・根拠の 3 つまでのタブで、どのタブと根拠を開くかは URL の値（tab・ev）で決める。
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
 * 根拠に無い PR と Issue の参照は GitHub へのリンクに（#1153）、URL はその URL へのリンクにする（#2601）
 */
function Linked({ text, ask, hrefOf }: { text: string; ask: Ask; hrefOf: EvidenceHref }) {
  // URL の一部が根拠の場所と同じでも、URL を途中で切らない
  return (
    <>
      {urlParts(text).map((part, index) => {
        if (typeof part === "string") return <EvidenceText key={index} text={part} ask={ask} hrefOf={hrefOf} />;
        return ask.evidence.some((e) => e.ref === part.url) ? <EvidenceText key={index} text={part.url} ask={ask} hrefOf={hrefOf} /> : <UrlText key={index} text={part.url} />;
      })}
    </>
  );
}

function EvidenceText({ text, ask, hrefOf }: { text: string; ask: Ask; hrefOf: EvidenceHref }) {
  // リンクの見出しは場所でなく文なので、同じ語が文に出てもリンクにしない
  const refs = ask.evidence.map((e, index) => ({ kind: e.kind, ref: e.ref, index })).filter(({ kind }) => kind !== "link").sort((a, b) => b.ref.length - a.ref.length);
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
      parts.push(<UrlText key={key} text={rest} />);
      break;
    }
    if (hit.at > 0) parts.push(<UrlText key={key++} text={rest.slice(0, hit.at)} />);
    parts.push(
      <SearchLink key={key++} className="nd-inline" search={hrefOf(hit.index)} data-evidence-link={hit.index}>
        {hit.ref}
      </SearchLink>,
    );
    rest = rest.slice(hit.at + hit.ref.length);
  }
  return <>{parts}</>;
}

/** 文の中の根拠の場所と PR・Issue の参照をリンクにした文。先に出す 5 つの並び（decision-outline.tsx）が、元の質問の文に使う */
export function AskText({ text, ask }: { text: string; ask: Ask }) {
  const { search } = usePlace();
  return <Linked text={text} ask={ask} hrefOf={(index) => evidenceSearch(search, index)} />;
}

/** 根拠の抜粋を「根拠」のタブで開くリンク。先に出す 5 つの並びの読む資料が使う（#1506） */
export function EvidenceLink({ index, children }: { index: number; children: ReactNode }) {
  const { search } = usePlace();
  return (
    <SearchLink search={evidenceSearch(search, index)} data-evidence-link={index}>
      {children}
    </SearchLink>
  );
}

/**
 * 概要のタブ。決めること・推奨・選択肢は先に出す 5 つの並び（decision-outline.tsx、#1488）が持つので出さない。
 * 取り次ぎの資料があるときだけ、元の質問の要点（なぜ聞いているか・分かったこと）を出す。値の無い欄は出さない。出すものが無ければ null
 */
function overviewItems(ask: Ask, relayed: boolean, hrefOf: EvidenceHref, t: (key: "local.ask.blocked" | "local.ask.changesIf" | "local.ask.reversible" | "local.ask.splitTargets") => string) {
  const targets = ask.design?.targets ?? [];
  return [
    // 承認が、確定のカードを出さずにプロジェクトを作る根拠になる（#3675）ことを、答える前に読めるようにする
    ...(targets.length === 0 ? [] : [{ name: t("local.ask.splitTargets"), value: targets.join(", ") }]),
    ...(relayed ? [{ name: t("local.ask.blocked"), value: <Linked text={ask.blocked} ask={ask} hrefOf={hrefOf} /> }] : []),
    ...(ask.changes_if === null ? [] : [{ name: t("local.ask.changesIf"), value: <Linked text={ask.changes_if} ask={ask} hrefOf={hrefOf} /> }]),
    ...(ask.reversible === null ? [] : [{ name: t("local.ask.reversible"), value: <Linked text={ask.reversible} ask={ask} hrefOf={hrefOf} /> }]),
  ];
}

function Overview({ ask, relayed, hrefOf }: { ask: Ask; relayed: boolean; hrefOf: EvidenceHref }) {
  const { t } = useI18n();
  return (
    <div data-part="ask-facts">
      <DetailList items={overviewItems(ask, relayed, hrefOf, t)} />
      {relayed ? (
        <>
          <h4>{t("local.ask.findings")}</h4>
          <ul>
            {ask.findings.map((finding, index) => (
              <li key={index}>
                <Linked text={finding} ask={ask} hrefOf={hrefOf} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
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
                  <td key={o.label}>
                    <Linked text={o.compare.find((c) => c.name === name)?.value ?? ""} ask={ask} hrefOf={hrefOf} />
                  </td>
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

/** 開くリンクの無い資料の、開けない理由 */
export function NoLinkNote({ evidence: { kind, excerpt } }: { evidence: { readonly kind: string; readonly excerpt: string } }) {
  const { t } = useI18n();
  return (
    <p className="nd-note" data-part="no-link">
      {t(kind === "output" ? "local.ask.noLink.output" : "local.ask.noLink.other")}
      {excerpt === "" ? t("local.ask.noLink.noExcerpt") : null}
    </p>
  );
}

/** 根拠の抜粋と、開くリンクか開けない理由。GitHub でも共有文書でもない URL は、行き先が分かるようにそのまま出す。chosen の根拠へ移ってフォーカスを置く */
function Evidence({ evidence, chosen, repo }: { evidence: Ask["evidence"]; chosen: number | null; repo: string | undefined }) {
  const { t } = useI18n();
  const refRepo = useContext(RefRepoContext);
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (chosen === null) return;
    const item = list.current?.querySelector<HTMLElement>(`[data-evidence="${chosen}"]`);
    item?.scrollIntoView?.({ block: "nearest" });
    item?.focus({ preventScroll: true });
  }, [chosen]);
  return (
    <ol ref={list} data-part="ask-evidence">
      {evidence.map((e, index) => {
        const href = openableUrl(e.url) ?? refHref(e.kind, e.ref, refRepo.repo, refRepo.redmine);
        return (
          <li key={index} data-evidence={index} tabIndex={-1} aria-current={chosen === index ? "true" : undefined}>
            <p>
              <StatusBadge tone="neutral" labelKey={`local.ask.evidenceKinds.${e.kind}`} />{" "}
              <EditorFileButton target={e.kind === "file" ? fileRefOf(e.ref, { issue: null, ...(repo === undefined ? {} : { repo }) }) : null}>
                <code>{e.ref}</code>
              </EditorFileButton>
              {href === null ? null : (
                <>
                  {" "}
                  <MaterialLink className="nd-inline" url={href}>
                    {href.startsWith("https://github.com/") ? t("local.ask.openGithub") : appPathOf(href) !== null ? t("local.ask.openHere") : href}
                  </MaterialLink>
                </>
              )}
            </p>
            {href === null ? <NoLinkNote evidence={e} /> : null}
            {e.note === null ? null : (
              <p>
                <UrlText text={e.note} />
              </p>
            )}
            {e.command === null ? null : <p className="nd-note">{t("local.ask.command", { command: e.command })}</p>}
            {/* 抜粋の無い資料に空の枠を出さない（#1488） */}
            {e.excerpt === "" ? null : <ExcerptBody text={e.excerpt} markdown={isMarkdownEvidence(e.kind, e.ref)} />}
            {e.clipped ? <p className="nd-note">{t("local.ask.clipped")}</p> : null}
            {e.redacted ? <p className="nd-note">{t("local.ask.redacted")}</p> : null}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * 判断資料。タブと開く根拠は URL の値で決める。概要は出すものがあるときだけ、選択肢の比較は取り次ぎの資料が無いときだけ出す
 * （取り次ぎの資料があれば、元の選択肢の名前を出さず、回答の選択肢を 1 組にする。#1488）
 * repo は、根拠のファイルのリポジトリ（owner/name）
 */
export function AskMaterial({ ask, repo, relayed = false }: { ask: Ask; repo?: string | undefined; relayed?: boolean }) {
  const { t } = useI18n();
  const { pathname, search } = usePlace();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);
  const hrefOf: EvidenceHref = (index) => evidenceSearch(search, index);
  const tabs = TABS.filter((name) => (name === "overview" ? overviewItems(ask, relayed, hrefOf, t).length > 0 : name === "compare" ? !relayed : true));
  const tab = tabs.find((name) => name === params.get("tab")) ?? tabs[0] ?? "evidence";
  const ev = Number(params.get("ev"));
  const chosen = tab === "evidence" && params.get("ev") !== null && Number.isInteger(ev) && ev >= 0 && ev < ask.evidence.length ? ev : null;
  const tabSearch = (name: Tab): string => {
    const next = new URLSearchParams(search);
    next.set("tab", name);
    next.delete("ev");
    return `?${next}`;
  };
  return (
    <>
      <div className="nd-modes nd-tabs" role="group" aria-label={t("local.ask.tabs.label")}>
        {tabs.map((name) => (
          <button key={name} type="button" aria-pressed={name === tab} onClick={() => void navigate({ pathname, search: tabSearch(name) }, { replace: true })}>
            {name === "evidence" ? `${t("local.ask.tabs.evidence")} ${ask.evidence.length}` : t(`local.ask.tabs.${name}`)}
          </button>
        ))}
      </div>
      <div data-tab={tab}>
        {tab === "overview" ? <Overview ask={ask} relayed={relayed} hrefOf={hrefOf} /> : tab === "compare" ? <Compare ask={ask} hrefOf={hrefOf} /> : <Evidence evidence={ask.evidence} chosen={chosen} repo={repo} />}
      </div>
    </>
  );
}
