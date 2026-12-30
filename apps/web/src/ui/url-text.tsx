import { useContext } from "react";
import { createPortal } from "react-dom";
import { isHiddenUrl, link, resolveLink } from "./document-body.tsx";
import { useExternalLink } from "./external-link.ts";
import { refParts, RefRepoContext, RefText } from "./github-ref.tsx";

// 承認と問い合わせの、Markdown でない文の中の URL を、資料の Markdown のリンクと同じ決まりと開き方のリンクにする部品（#2601・#3491）。
// Markdown の解析（GFM の自動リンク）を使わないのは、URL の直後の全角の文字までリンクに含めるため

// URL に書ける ASCII の字だけを当て、全角の文字で止める。角かっこは、文が URL を囲む印に使うので、伏せた印だけを含める
const URL_PATTERN = /(?<![\w+.-])https?:\/\/(?:[\w\-.~:/?#@!$&'()*+,;=%]|\[redacted\])+/g;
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

/** 文を、ただの文字と `https://` か `http://` の URL の並びに分ける */
export function urlParts(text: string): (string | { url: string })[] {
  const parts: (string | { url: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimmed(match[0]);
    if (!isHiddenUrl(url) && !URL.canParse(url)) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push({ url });
    last = match.index + url.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** 自由な文。URL と、PR・Issue の参照（github-ref.tsx）をリンクにする。伏せた値の入った URL は、押せない形で理由を添える。参照のリポジトリと管理先は RefRepoContext のもの */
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
        return link(resolveLink(part.url, "app-or-web-confirm", window.location.origin), part.url, index, follow);
      })}
      {/* 段落の中にはダイアログを置けないので、文の外に描く */}
      {dialog === null ? null : createPortal(dialog, document.body)}
    </>
  );
}
