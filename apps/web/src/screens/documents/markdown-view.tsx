import type { Element, Properties } from "hast";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { common, createLowlight } from "lowlight";
import { type ComponentProps, type ReactNode, useEffect, useMemo, useState } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { CopyButton } from "../../ui/copy-button.tsx";
import { useExternalLink } from "../../ui/external-link.ts";
import { createDiagramRenderer, type DiagramRenderer } from "./diagram-frame.ts";
import { Diagram } from "./diagram.tsx";
import { type DocumentLink, type OpenDocument, resolveDocumentLink } from "./links.ts";
import { type MarkdownTree, textOf } from "./markdown.ts";

// 無害化した構文木を React の要素にする

// 色分けに時間のかかる大きなコードは、そのまま出す
const MAX_HIGHLIGHT = 100_000;
const lowlight = createLowlight(common);

type Props<T extends keyof React.JSX.IntrinsicElements> = ComponentProps<T> & { node?: Element | undefined };

function CodeBlock({ language, source }: { language: string; source: string }) {
  const body = useMemo(
    () => (lowlight.registered(language) && source.length <= MAX_HIGHLIGHT ? toJsxRuntime(lowlight.highlight(language, source), { Fragment, jsx, jsxs }) : source),
    [language, source],
  );
  return (
    <div className="nd-code-block">
      <div className="nd-code-head">
        <span>{language}</span>
        <CopyButton text={source} labelKey="copy.code" />
      </div>
      <div className="nd-scroll" tabIndex={0}>
        <pre>
          <code>{body}</code>
        </pre>
      </div>
    </div>
  );
}

function languageOf(properties: Properties): string {
  const names = properties["className"];
  const name = Array.isArray(names) ? names.map(String).find((n) => n.startsWith("language-")) : undefined;
  return name?.slice("language-".length).toLowerCase() ?? "";
}

export type MarkdownViewProps = {
  tree: MarkdownTree;
  open: OpenDocument;
  // 同じ版の文書を開く URL
  documentTo: (path: string, hash: string) => string;
  origin?: string;
  // リンクの行き先。無ければ、文書ビューアの決まり（links.ts）で決める
  resolve?: (href: string) => DocumentLink | null;
  // 画像の URL。無ければ画像を出さず、代わりの文とリンクを出す
  imageUrl?: (src: string) => string | undefined;
  // 図を描く口。テストで差し替える
  renderer?: DiagramRenderer;
};

// 読み込めなければ（つながらない間など）代わりの文を出す
function DocumentImage({ src, alt, fallback }: { src: string; alt: string; fallback: ReactNode }) {
  const [failed, setFailed] = useState(false);
  return failed ? <>{fallback}</> : <img src={src} alt={alt} onError={() => setFailed(true)} />;
}

export function MarkdownView({ tree, open, documentTo, origin = window.location.origin, resolve, imageUrl, renderer }: MarkdownViewProps) {
  const { t } = useI18n();
  const { follow, dialog } = useExternalLink();
  const [own] = useState(createDiagramRenderer);
  const diagrams = renderer ?? own;
  useEffect(() => () => own.dispose(), [own]);

  // 見出しの目次の開け閉めや確認のダイアログで、文書の全体を作り直さない
  const content = useMemo(() => {
    const linkOf = resolve ?? ((href: string) => resolveDocumentLink(href, open, origin));
    const anchor = (target: DocumentLink | null, children: ReactNode, rest: object = {}) => {
      switch (target?.kind) {
        case "anchor":
          return <Link {...rest} className="nd-inline" to={documentTo(open.path, target.hash)}>{children}</Link>;
        case "document":
          return <Link className="nd-inline" to={documentTo(target.path, target.hash)}>{children}</Link>;
        case "app":
          return <Link className="nd-inline" to={target.to}>{children}</Link>;
        case "external":
          return <a className="nd-inline" href={target.href} target="_blank" rel="noopener noreferrer">{children}</a>;
        case "confirm":
          return <button type="button" className="nd-inline nd-link-button" onClick={() => follow(target.href)}>{children}</button>;
        default:
          return <>{children}</>;
      }
    };
    return toJsxRuntime(tree.root, {
      Fragment,
      jsx,
      jsxs,
      passNode: true,
      components: {
        // 脚注の行き来は、戻り先の id と読み上げの名前を残す
        a: ({ node: _node, href, children, target: _target, rel: _rel, ...rest }: Props<"a">) => (href === undefined ? <a {...rest}>{children}</a> : anchor(linkOf(href), children, rest)),
        img: ({ alt, src }: Props<"img">) => {
          const target = typeof src === "string" ? linkOf(src) : null;
          const instead = (
            <span className="nd-docs-image">
              {alt || t("screens.documents.image.none")} {anchor(target, t("screens.documents.image.open"))}
            </span>
          );
          const url = typeof src === "string" ? imageUrl?.(src) : undefined;
          return url === undefined ? instead : <DocumentImage src={url} alt={alt ?? ""} fallback={instead} />;
        },
        pre: ({ node, children }: Props<"pre">) => {
          const code = node?.children.find((child): child is Element => child.type === "element" && child.tagName === "code");
          if (code === undefined) return <pre>{children}</pre>;
          const language = languageOf(code.properties);
          const source = textOf(code).replace(/\n$/, "");
          return language === "mermaid" ? <Diagram source={source} renderer={diagrams} /> : <CodeBlock language={language} source={source} />;
        },
        table: ({ node: _node, children }: Props<"table">) => (
          <div className="nd-scroll" tabIndex={0}>
            <table>{children}</table>
          </div>
        ),
      },
    });
  }, [tree, open, documentTo, origin, resolve, imageUrl, diagrams, t, follow]);

  return (
    <>
      {content}
      {dialog}
    </>
  );
}
