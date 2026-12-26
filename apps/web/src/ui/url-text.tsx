import { useContext } from "react";
import { createPortal } from "react-dom";
import { link, resolveLink } from "./document-body.tsx";
import { useExternalLink } from "./external-link.ts";
import { refParts, RefRepoContext, RefText } from "./github-ref.tsx";

// Markdown でない文の中の `https://` の URL を、会話や文書の Markdown のリンクと同じ決まりと開き方のリンクにする部品（#2601）。
// Markdown の解析（GFM の自動リンク）を使わないのは、URL の直後の全角の文字までリンクに含めるため

// URL に書ける ASCII の字だけを当て、全角の文字で止める。角かっこは、文が URL を囲む印に使うので含めない
const URL_PATTERN = /(?<![\w+.-])https:\/\/[\w\-.~:/?#@!$&'()*+,;=%]+/g;
const TRAILING = "?!.,:;*_~'";

/** URL の直後の句読点・強調の記号と、URL の中で開いていない閉じかっこを除く */
function trimmed(url: string): string {
  let end = url.length;
  let unopened = url.split(")").length - url.split("(").length;
  for (; end > 0; end--) {
    const last = url.charAt(end - 1);
    if (last === ")" && unopened > 0) unopened--;
    else if (!TRAILING.includes(last)) break;
  }
  return url.slice(0, end);
}

/** 文を、ただの文字と `https://` の URL の並びに分ける */
export function urlParts(text: string): (string | { url: string })[] {
  const parts: (string | { url: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimmed(match[0]);
    if (!URL.canParse(url)) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push({ url });
    last = match.index + url.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** 自由な文。`https://` の URL と、PR・Issue の参照（github-ref.tsx）をリンクにする。参照のリポジトリと管理先は RefRepoContext のもの */
export function UrlText({ text }: { text: string }) {
  const { repo, redmine } = useContext(RefRepoContext);
  const { follow, dialog } = useExternalLink();
  const isRef = (url: string): boolean => {
    const [part] = refParts(url, repo, redmine);
    return typeof part === "object" && part.text === url;
  };
  return (
    <>
      {urlParts(text).map((part, index) => {
        if (typeof part === "string") return <RefText key={index} text={part} />;
        if (isRef(part.url)) return <RefText key={index} text={part.url} />;
        return link(resolveLink(part.url, "app-or-https-confirm", window.location.origin), part.url, index, follow);
      })}
      {/* 段落の中にはダイアログを置けないので、文の外に描く */}
      {dialog === null ? null : createPortal(dialog, document.body)}
    </>
  );
}
