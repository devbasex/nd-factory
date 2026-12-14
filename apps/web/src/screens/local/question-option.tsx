import type { LocalOption } from "@nd-factory/contracts/local-question";
import { useContext } from "react";
import { DocumentBody } from "../../ui/document-body.tsx";
import { linkParts, SessionRepoContext } from "./session-links.ts";

// 選択肢の説明と見本（#624）。説明は Markdown として出し、`#番号`・`ファイル名:行`・URL をリンクにする。
// 見本は Claude Code の端末と同じく、書かれた文字のまま等幅で出し、リンクにしない

/** Claude の文（直前の本文・説明）を、セッションのリポジトリへのリンクを付けて出す */
export function LinkedText({ markdown, copyCode = false }: { markdown: string; copyCode?: boolean }) {
  const repo = useContext(SessionRepoContext);
  return <DocumentBody markdown={markdown} links="app-or-https-confirm" copyCode={copyCode} autolink={(text) => linkParts(text, repo)} />;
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
