import type { LocalOption } from "@nd-factory/contracts/local-question";
import { useContext } from "react";
import { useI18n } from "../../i18n/context.ts";
import { DocumentBody } from "../../ui/document-body.tsx";
import { RefLink, RefRepoContext } from "../../ui/github-ref.tsx";
import { EditorFileButton, EditorOpenerContext } from "./editor-open.tsx";
import { linkParts, SessionRepoContext } from "./session-links.ts";

// 選択肢の説明と見本（#624）。説明は Markdown として出し、`#番号`・`ファイル名:行`・URL をリンクにする。
// 見本は Claude Code の端末と同じく、書かれた文字のまま等幅で出し、リンクにしない

/**
 * 質問の材料として読む Claude の文（直前の本文・説明）を、番号と `ファイル名:行` のリンクを付けて出す。エディターを開けるときは、`ファイル名:行` の名前で
 * パネルのその行を開き、GitHub へのリンクを横に残す
 */
export function LinkedText({ markdown, copyCode = false }: { markdown: string; copyCode?: boolean }) {
  const { t } = useI18n();
  const refs = useContext(RefRepoContext);
  const repo = useContext(SessionRepoContext);
  const editor = useContext(EditorOpenerContext);
  const autolink = (text: string) =>
    linkParts(text, refs, repo).map((part) => {
      if (typeof part === "string") return part;
      if (!("file" in part)) return { node: <RefLink part={part} /> };
      if (editor === null) return part;
      const target = { ...part.file, issue: null, ...(repo === null ? {} : { repo: repo.repository }) };
      return { text: part.text, url: part.url, label: t("local.editor.github"), lead: <EditorFileButton target={target}>{part.text}</EditorFileButton> };
    });
  return <DocumentBody markdown={markdown} links="app-or-https-confirm" copyCode={copyCode} autolink={autolink} trackerUrl={repo?.redmine?.url ?? null} />;
}

export function OptionDetails({ option, id }: { option: LocalOption; id?: string }) {
  if (option.description === null && option.preview === null) return null;
  return (
    <div className="nd-option-details" {...(id === undefined ? {} : { id })}>
      {option.description === null ? null : <LinkedText markdown={option.description} />}
      {option.preview === null ? null : (
        <div className="nd-scroll" tabIndex={0} data-part="preview">
          <pre>
            <code>{option.preview}</code>
          </pre>
        </div>
      )}
    </div>
  );
}
