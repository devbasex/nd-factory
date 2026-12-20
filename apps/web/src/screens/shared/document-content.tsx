import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import type { Approval } from "./approval-material.tsx";

// 読む資料の中身（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1506）。`nd-approvals escalate` が実物から取ったものを、開かなくても判断の裏付けになる長さで出す。
// 長い抜粋は初めの数行だけを出し、続きは折り畳む。中身を持たない前の版の資料は、抜粋があればそれだけを出す

export type DocumentEvidence = NonNullable<Approval["relay"]>["evidence"][number];
type Content = NonNullable<DocumentEvidence["content"]>;
type Pull = Extract<Content, { kind: "pull" }>;

/** 折り畳まずに出す抜粋の行と字 */
const HEAD_LINES = 6;
const HEAD_CHARS = 300;

/** 抜粋を、先に出す所と折り畳む続きに分ける。続きが無ければ rest は空 @internal */
export function splitExcerpt(excerpt: string): { readonly head: string; readonly rest: string } {
  const lines = excerpt.split("\n").slice(0, HEAD_LINES).join("\n");
  const head = lines.length > HEAD_CHARS ? [...lines].slice(0, HEAD_CHARS).join("") : lines;
  return { head, rest: excerpt.slice(head.length).replace(/^\n/, "") };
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

function Excerpt({ excerpt }: { excerpt: string }) {
  const { t } = useI18n();
  const { head, rest } = splitExcerpt(excerpt);
  return (
    <div data-content="excerpt">
      <div className="nd-scroll nd-code nd-excerpt">
        <pre>{head}</pre>
      </div>
      {rest === "" ? null : (
        <details>
          <summary>{t("local.outline.content.rest")}</summary>
          <div className="nd-scroll nd-code nd-excerpt">
            <pre>{rest}</pre>
          </div>
        </details>
      )}
    </div>
  );
}

/** 読む資料 1 件の中身 */
export function DocumentContent({ evidence: { content, excerpt, clipped, redacted } }: { evidence: DocumentEvidence }) {
  const { t } = useI18n();
  if (content?.kind === "unavailable") {
    return (
      <p className="nd-note" data-content="unavailable">
        {t("local.outline.content.unavailable")}
      </p>
    );
  }
  return (
    <>
      {content === undefined || content.kind === "file" ? null : <p data-content="title">{content.title}</p>}
      {content?.kind === "pull" || content?.kind === "commit" ? <Changes changes={content.changes} /> : null}
      {content?.kind === "pull" ? <PullState ci={content.ci} reviews={content.reviews} /> : null}
      {excerpt === "" ? null : <Excerpt excerpt={excerpt} />}
      {clipped ? <p className="nd-note">{t("local.outline.content.clipped")}</p> : null}
      {redacted ? <p className="nd-note">{t("local.ask.redacted")}</p> : null}
    </>
  );
}
