import { SECRET_TOOL_GROUPS, SECRET_TOOLS, type RegisteredTool, type SecretTool } from "@nd-factory/contracts/secret-tools";
import { useId, useState } from "react";
import { Link } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { secretToolKey, type Translator } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { useCancel } from "./settings/settings-pane.tsx";

// シークレットの登録で最初に選ぶツールと、選んだ後の案内（docs/nd-factory/detail/secrets.md の「登録で選べるツール」）。
// 選べるものは contracts の一覧だけが決め、ここはツールごとの分岐を持たない

// 一覧に無いものを登録する選択肢。ツールの id と同じ所で使い、空の欄を開く
const OTHER = "other";

const fold = (text: string) => text.normalize("NFKC").toLowerCase();

function matches(tool: SecretTool, query: string, t: Translator): boolean {
  const names = "names" in tool ? tool.names : [];
  const text = fold([t(secretToolKey(tool.id, "name")), ...names, ...(tool.aliases ?? [])].join("\n"));
  return fold(query).split(/\s+/).every((word) => text.includes(word));
}

type HeadingTag = "h2" | "h3";

export function ToolPicker({ Heading, onPick, onCancel }: { Heading: HeadingTag; onPick: (id: string) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const [query, setQuery] = useState("");
  const cancel = useCancel({ dirty: false, busy: false, onCancel });
  const found = SECRET_TOOLS.filter((tool) => matches(tool, query, t));
  return (
    <div ref={cancel.box} data-part="secret-tools">
      <Heading tabIndex={-1} data-pane-title="">
        {t("screens.secrets.add")}
      </Heading>
      <p className="nd-note">{t("screens.secrets.tools.pickLead")}</p>
      <div className="nd-field">
        <label htmlFor={id}>{t("screens.secrets.tools.search")}</label>
        <input id={id} type="search" autoComplete="off" value={query} onChange={(event) => setQuery(event.target.value)} />
      </div>
      <p className="nd-note" role="status">
        {found.length === 0 ? t("screens.secrets.tools.notFound") : t("screens.secrets.tools.found", { count: found.length })}
      </p>
      {SECRET_TOOL_GROUPS.map((group) => {
        const tools = found.filter((tool) => tool.group === group);
        return tools.length === 0 ? null : (
          <div key={group} role="group" aria-labelledby={`${id}-${group}`}>
            <p id={`${id}-${group}`} className="nd-search-group">
              {t(`screens.secrets.tools.groups.${group}`)}
            </p>
            <div className="nd-tool-options">
              {tools.map((tool) => (
                <Button key={tool.id} data-opens={tool.id} onClick={() => onPick(tool.id)}>
                  {t(secretToolKey(tool.id, "name"))}
                </Button>
              ))}
            </div>
          </div>
        );
      })}
      <p className="nd-note">{t("screens.secrets.tools.otherNote")}</p>
      <Button data-opens={OTHER} onClick={() => onPick(OTHER)}>
        {t("screens.secrets.tools.other")}
      </Button>
      <div className="nd-pane-actions">
        <Button onClick={cancel.request}>{t("common.cancel")}</Button>
      </div>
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
  const { t } = useI18n();
  const cancel = useCancel({ dirty: false, busy: false, onCancel });
  const name = t(secretToolKey(tool.id, "name"));
  return (
    <div ref={cancel.box} data-part="tool-elsewhere">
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
        <Button onClick={cancel.request}>{t("common.close")}</Button>
      </div>
    </div>
  );
}
