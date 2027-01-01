import type { Nodes } from "mdast";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { DocumentBody } from "../../ui/document-body.tsx";
import { parseMarkdown } from "../../ui/parse-markdown.ts";
import type { Approval } from "./approval-material.tsx";

// 読む資料の中身（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1506）。`nd-approvals escalate` が実物から取ったものを、開かなくても判断の裏付けになる長さで出す。
// 長い抜粋は初めの数行だけを出し、続きは折り畳む。中身を持たない前の版の資料は、抜粋があればそれだけを出す。
// Markdown の資料（Issue と PR の本文・.md のファイル）の抜粋は、文書と同じ部品で描き、ブロックの切れ目で切る（#1661）。ほかは等幅のまま出す

/** @internal */
export type DocumentEvidence = NonNullable<Approval["relay"]>["evidence"][number];
/** 中身を出すのに要る欄。取り次ぎの資料の読む資料と、質問の根拠のどちらも持つ */
export type ShownEvidence = Omit<DocumentEvidence, "kind" | "title"> & { readonly kind: string };
type Content = NonNullable<DocumentEvidence["content"]>;
type Pull = Extract<Content, { kind: "pull" }>;

/** 折り畳まずに出す抜粋の行と字 */
const HEAD_LINES = 6;
const HEAD_CHARS = 300;

const headOf = (lines: string): string => (lines.length > HEAD_CHARS ? [...lines].slice(0, HEAD_CHARS).join("") : lines);

/** 抜粋を、先に出す所と折り畳む続きに分ける。続きが無ければ rest は空 @internal */
export function splitExcerpt(excerpt: string): { readonly head: string; readonly rest: string } {
  const head = headOf(excerpt.split("\n").slice(0, HEAD_LINES).join("\n"));
  return { head, rest: excerpt.slice(head.length).replace(/^\n/, "") };
}

/** 資料が Markdown か。Issue と PR の本文（節の見出しを指すものを含む）と、.md のファイルを Markdown とみなす */
export function isMarkdownEvidence(kind: string, ref: string): boolean {
  if (kind === "issue") return true;
  if (kind !== "file") return false;
  return /\.(md|markdown|mdx)(#[^/]*)?$/i.test(ref.replace(/:\d+(-\d+)?$/, ""));
}

/** 切ってよい所（抜粋の先頭からの位置）。ブロックの終わり・一番上の箇条書きの項目の終わり・段落の中の行の終わり */
function cutsOf(excerpt: string, node: Nodes, top: boolean): number[] {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return [];
  if (top && node.type === "list") return node.children.flatMap((item) => cutsOf(excerpt, item, false));
  if (node.type !== "paragraph") return [end];
  const breaks = [...excerpt.slice(start, end).matchAll(/\n/g)].map((m) => start + m.index);
  return [...breaks, end];
}

/**
 * Markdown の抜粋を、先に出す所と折り畳む続きに分ける。表・箇条書きの項目・コードの途中では切らない。
 * 初めの 6 行（300 字まで）に収まる一番遅い切れ目で切り、収まる切れ目が無ければ最初の切れ目で切る @internal
 */
export function splitMarkdownExcerpt(excerpt: string): { readonly head: string; readonly rest: string } {
  const tree = parseMarkdown(excerpt);
  if (tree === null) return splitExcerpt(excerpt);
  const cuts = tree.children.flatMap((node) => cutsOf(excerpt, node, true)).filter((at) => at > 0 && at < excerpt.length);
  const fits = (at: number) => {
    const head = excerpt.slice(0, at);
    return head.split("\n").length <= HEAD_LINES && [...head].length <= HEAD_CHARS;
  };
  const last = tree.children.at(-1)?.position?.end.offset ?? excerpt.length;
  if (fits(excerpt.length) || cuts.length === 0) return { head: excerpt, rest: "" };
  const at = cuts.filter(fits).at(-1) ?? cuts[0]!;
  // 終わりの空白だけが残るなら、続きを出さない
  if (at >= last) return { head: excerpt, rest: "" };
  return { head: excerpt.slice(0, at).trimEnd(), rest: excerpt.slice(at).trimStart() };
}

/** 抜粋の本文。Markdown なら文書と同じ部品で描き（生の HTML とスクリプトは描かない）、ほかは等幅で出す */
export function ExcerptBody({ text, markdown }: { text: string; markdown: boolean }) {
  return markdown ? (
    <div className="nd-excerpt" data-format="markdown">
      <DocumentBody markdown={text} links="app-or-web-confirm" />
    </div>
  ) : (
    <div className="nd-scroll nd-code nd-excerpt">
      <pre>{text}</pre>
    </div>
  );
}

function Changes({ changes }: { changes: Pull["changes"] }) {
  const { t } = useI18n();
  const hidden = changes.total - changes.files.length;
  return (
    <div data-content="changes">
      <p>{t("local.outline.content.changes", { count: changes.total, additions: changes.additions, deletions: changes.deletions })}</p>
      <ul>
        {changes.files.map((file) => (
          <li key={file.path}>
            <code>{file.path}</code> {t("local.outline.content.lines", { additions: file.additions, deletions: file.deletions })}
          </li>
        ))}
      </ul>
      {hidden > 0 ? <p className="nd-note">{t("local.outline.content.moreFiles", { count: hidden })}</p> : null}
    </div>
  );
}

function PullState({ ci, reviews }: { ci: Pull["ci"]; reviews: Pull["reviews"] }) {
  const { t, locale, timeZone } = useI18n();
  const time = formatDateTime(ci.as_of, { locale, timeZone });
  const { approved, changes_requested: requested, commented } = reviews;
  return (
    <>
      <p data-content="ci">
        {ci.passed + ci.failed + ci.running === 0 ? t("local.outline.content.ciNone", { time }) : t("local.outline.content.ci", { passed: ci.passed, failed: ci.failed, running: ci.running, time })}
      </p>
      <p data-content="reviews">{approved + requested + commented === 0 ? t("local.outline.content.reviewsNone") : t("local.outline.content.reviews", { approved, requested, commented })}</p>
    </>
  );
}

function Excerpt({ excerpt, markdown }: { excerpt: string; markdown: boolean }) {
  const { t } = useI18n();
  const { head, rest } = markdown ? splitMarkdownExcerpt(excerpt) : splitExcerpt(excerpt);
  return (
    <div data-content="excerpt">
      <ExcerptBody text={head} markdown={markdown} />
      {rest === "" ? null : (
        <details>
          <summary>{t("local.outline.content.rest")}</summary>
          <ExcerptBody text={rest} markdown={markdown} />
        </details>
      )}
    </div>
  );
}

/** 読む資料 1 件の中身 */
export function DocumentContent({ evidence: { kind, ref, url, content, excerpt, clipped, redacted } }: { evidence: ShownEvidence }) {
  const { t } = useI18n();
  if (content?.kind === "unavailable") {
    return (
      <p className="nd-note" data-content="unavailable">
        {t(url === null ? "local.outline.content.unavailableNoLink" : "local.outline.content.unavailable")}
      </p>
    );
  }
  return (
    <>
      {content === undefined || content.kind === "file" ? null : <p data-content="title">{content.title}</p>}
      {content?.kind === "pull" || content?.kind === "commit" ? <Changes changes={content.changes} /> : null}
      {content?.kind === "pull" ? <PullState ci={content.ci} reviews={content.reviews} /> : null}
      {excerpt === "" ? null : <Excerpt excerpt={excerpt} markdown={isMarkdownEvidence(kind, ref)} />}
      {clipped ? <p className="nd-note">{t(url === null ? "local.ask.clipped" : "local.outline.content.clipped")}</p> : null}
      {redacted ? <p className="nd-note">{t("local.ask.redacted")}</p> : null}
    </>
  );
}
