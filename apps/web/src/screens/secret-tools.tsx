import { type RegisteredTool, SECRET_TOOL_GROUPS, SECRET_TOOLS, type SecretTool } from "@nd-factory/contracts/secret-tools";
import { type KeyboardEvent, useId, useRef } from "react";
import { Link } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { secretToolKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";

// シークレットの登録で最初に選ぶツールと、選んだ後の案内（docs/nd-factory/detail/secrets.md の「登録で選べるツール」）。
// 選べるものは contracts の一覧だけが決め、ここはツールごとの分岐を持たない

const fold = (text: string) => text.normalize("NFKC").toLowerCase();

function matches(tool: SecretTool, query: string): boolean {
  const values = "names" in tool ? [...tool.names, ...[...tool.labels, ...(tool.summary === undefined ? [] : [tool.summary])].flatMap(({ ja, en }) => [ja, en])] : [];
  const text = fold([tool.name.ja, tool.name.en, ...values, ...(tool.aliases ?? [])].join("\n"));
  return fold(query)
    .trim()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** 検索に当たるツール。空なら、すべて */
export const toolsFound = (query: string): readonly SecretTool[] => SECRET_TOOLS.filter((tool) => matches(tool, query));

// 登録するものの分類。ほかの分類（ログインするものと断るもの）は、一覧の終わりに畳む
const LISTED = SECRET_TOOL_GROUPS.filter((group) => group !== "login" && group !== "refused");

type HeadingTag = "h2" | "h3";

type PickerProps = {
  query: string;
  onQuery: (query: string) => void;
  onPick: (tool: SecretTool) => void;
  /** 一覧に無いものを、自由入力で登録する */
  onOther: () => void;
  /** 一覧を出すか。自由入力の欄を代わりに出している間は、検索だけを残す */
  listed: boolean;
};

/** ツールの検索と一覧。一覧の行は、Tab のほかに矢印キーでも移れる */
export function ToolPicker({ query, onQuery, onPick, onOther, listed }: PickerProps) {
  const { t, locale } = useI18n();
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const found = toolsFound(query);
  const outside = found.filter((tool) => !("names" in tool));

  const row = (key: string, name: string, note: string, onClick: () => void) => (
    <li key={key}>
      <button type="button" className="nd-tool-option" data-tool={key} onClick={onClick}>
        <strong>{name}</strong>
        <span className="nd-note">{note}</span>
      </button>
    </li>
  );
  const noteOf = (tool: SecretTool) => {
    if (!("names" in tool)) return t(tool.group === "login" ? "screens.secrets.tools.loginSub" : "screens.secrets.tools.refusedSub");
    return tool.summary?.[locale] ?? tool.labels.map((label) => label[locale]).join("・");
  };
  const toolRow = (tool: SecretTool) => row(tool.id, tool.name[locale], noteOf(tool), () => onPick(tool));

  // 並びの順は見た目の順と同じなので、上下は同じ列の隣、左右は並びの隣へ移る
  const onArrow = (event: KeyboardEvent<HTMLElement>) => {
    const stops = [...(list.current?.querySelectorAll<HTMLElement>(".nd-tool-option, summary") ?? [])].filter((stop) => stop.tagName === "SUMMARY" || stop.closest("details:not([open])") === null);
    const at = stops.indexOf(event.target as HTMLElement);
    const left = stops[at]?.getBoundingClientRect().left;
    const inColumn = (stop: HTMLElement) => stop.getBoundingClientRect().left === left;
    let next: HTMLElement | undefined;
    if (event.key === "ArrowDown") next = stops.slice(at + 1).find(inColumn) ?? stops[at + 1];
    else if (at !== -1 && event.key === "ArrowUp") next = stops.slice(0, at).findLast(inColumn) ?? stops[at - 1];
    else if (at !== -1 && event.key === "ArrowRight") next = stops[at + 1];
    else if (at !== -1 && event.key === "ArrowLeft") next = stops[at - 1];
    if (next === undefined) return;
    event.preventDefault();
    next.focus();
  };

  return (
    <div data-part="secret-tools">
      <div className="nd-field">
        <label htmlFor={id}>{t("screens.secrets.tools.search")}</label>
        <input id={id} type="search" autoComplete="off" value={query} onChange={(event) => onQuery(event.target.value)} onKeyDown={onArrow} />
      </div>
      <p className="nd-note" role="status">
        {found.length === 0 ? t("screens.secrets.tools.notFound") : t("screens.secrets.tools.found", { count: found.length })}
      </p>
      {!listed ? null : (
        <div ref={list} onKeyDown={onArrow}>
          {LISTED.map((group) => {
            const tools = found.filter((tool) => tool.group === group);
            return tools.length === 0 ? null : (
              <div key={group} role="group" aria-labelledby={`${id}-${group}`}>
                <p id={`${id}-${group}`} className="nd-search-group">
                  {t(`screens.secrets.tools.groups.${group}`)}
                </p>
                <ul className="nd-tool-options">{tools.map(toolRow)}</ul>
              </div>
            );
          })}
          <ul className="nd-tool-options" data-part="tool-other">
            {row("other", t("screens.secrets.tools.other"), t("screens.secrets.tools.otherNote"), onOther)}
          </ul>
          {outside.length === 0 ? null : (
            <details open={query.trim() !== ""} data-part="tools-elsewhere">
              <summary>{t("screens.secrets.tools.notHere")}</summary>
              <ul className="nd-tool-options">{outside.map(toolRow)}</ul>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

const SiteLink = ({ url }: { url: string }) => {
  const { t } = useI18n();
  return (
    <p>
      <a href={url} target="_blank" rel="noopener noreferrer">
        {t("screens.secrets.tools.openSite", { host: new URL(url).host })}
      </a>
    </p>
  );
};

/** 発行の手順と勧める権限。登録の欄の上に出す */
export function ToolGuide({ tool }: { tool: RegisteredTool }) {
  const { t } = useI18n();
  return (
    <div data-part="tool-guide">
      <p>
        <strong>{t("screens.secrets.tools.how")}</strong>: {t(secretToolKey(tool.id, "how"))}
      </p>
      <SiteLink url={tool.url} />
      <p>
        <strong>{t("screens.secrets.tools.scope")}</strong>: {t(secretToolKey(tool.id, "scope"))}
      </p>
    </div>
  );
}

type ElsewhereProps = { tool: Exclude<SecretTool, RegisteredTool>; Heading: HeadingTag; onRepick: () => void; onCancel: () => void };

/** シークレットに登録しないものの行き先。値の欄は出さない */
export function ToolElsewhere({ tool, Heading, onRepick, onCancel }: ElsewhereProps) {
  const { t, locale } = useI18n();
  const name = tool.name[locale];
  return (
    <div data-part="tool-elsewhere">
      <Heading tabIndex={-1} data-pane-title="">
        {name}
      </Heading>
      {tool.group === "login" ? (
        <>
          <p>{t("screens.secrets.tools.loginNote", { name })}</p>
          <p>
            <Link to={`${routePath("R19")}?${new URLSearchParams({ item: "auth" })}`}>{t("screens.secrets.tools.openLogin")}</Link>
          </p>
        </>
      ) : (
        <>
          <p>
            <strong>{t("screens.secrets.tools.reason")}</strong>: {t(secretToolKey(tool.id, "reason"))}
          </p>
          <p>
            <strong>{t("screens.secrets.tools.instead")}</strong>: {t(secretToolKey(tool.id, "how"))}
          </p>
          <SiteLink url={tool.url} />
        </>
      )}
      <div className="nd-pane-actions">
        <Button onClick={onRepick}>{t("screens.secrets.tools.repick")}</Button>
        <Button onClick={onCancel}>{t("common.close")}</Button>
      </div>
    </div>
  );
}
