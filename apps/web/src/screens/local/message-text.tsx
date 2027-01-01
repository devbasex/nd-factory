import type { Nodes } from "mdast";
import { Fragment, useContext } from "react";
import { DocumentBody } from "../../ui/document-body.tsx";
import { parseMarkdown } from "../../ui/parse-markdown.ts";
import { RefLink, refParts, RefRepoContext, RefText } from "../../ui/github-ref.tsx";

// 会話の発言の文（#1969）。番号をリンクにするのは AI の責務で、ここは AI の付け忘れと、人が書いた番号を補う。
// 見つけ方・行き先・開き方は github-ref.tsx の決まりに従う

/** AI の発言。Markdown で描き、コードとリンクの外の番号をリンクにする */
export function MessageMarkdown({ markdown }: { markdown: string }) {
  const { repo, redmine, repositories } = useContext(RefRepoContext);
  const autolink = (text: string) => refParts(text, repo, redmine, repositories).map((part) => (typeof part === "string" ? part : { node: <RefLink part={part} /> }));
  return <DocumentBody markdown={markdown} links="app-or-https-confirm" copyCode autolink={autolink} />;
}

// 番号を探さない節。AI の発言（DocumentBody）が、中の番号をリンクにしないものとそろえる
const UNTOUCHED: ReadonlySet<Nodes["type"]> = new Set(["code", "inlineCode", "link", "linkReference", "definition", "image", "imageReference"]);
// 参照には必ずある字の並び。無ければ、Markdown の解析を省く
const MAYBE_REF = /#R?\d/;

/** 文の中の、番号を探さない範囲（コードとリンク）の始まりと終わり */
function untouched(node: Nodes): (readonly [number, number])[] {
  if (UNTOUCHED.has(node.type)) return [[node.position?.start.offset ?? 0, node.position?.end.offset ?? 0]];
  return "children" in node ? node.children.flatMap(untouched) : [];
}

/** 人の発言。書かれた文字のまま出し、AI の発言と同じく、コードとリンクの外の番号だけをリンクにする */
export function PlainMessage({ text }: { text: string }) {
  const tree = MAYBE_REF.test(text) ? parseMarkdown(text) : null;
  if (tree === null) return text;
  const skipped = untouched(tree);
  return (
    <>
      {[...skipped, [text.length, text.length] as const].map(([start, end], i) => (
        <Fragment key={i}>
          <RefText text={text.slice(skipped[i - 1]?.[1] ?? 0, start)} />
          {text.slice(start, end)}
        </Fragment>
      ))}
    </>
  );
}
