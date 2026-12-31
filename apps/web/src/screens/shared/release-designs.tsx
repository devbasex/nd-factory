import { imageTypeOf } from "@nd-factory/contracts/image-type";
import { APPROVAL_CATEGORIES } from "@nd-factory/contracts/rows/decisions";
import type { RefObject } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { Translator } from "../../i18n/translate.ts";
import { issueRefText } from "../../ui/github-ref.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { UrlText } from "../../ui/url-text.tsx";
import type { Approval } from "./approval-material.tsx";
import { type DesignRow, DocumentLink, Files, type KnownDesign, MockImage } from "./design-material.tsx";
import { DiffText } from "./diff-text.tsx";
import { useKeptFolds, useReturnPlace } from "./return-place.ts";

// 設計・リリース承認の、入る Issue ごとの設計書とモック（docs/nd-factory/detail/decisions.md の「リリースの設計の並び」、#3096）

type Change = KnownDesign["changes"][number];
type Approved = NonNullable<DesignRow["approved"]>;

// 状態は強い順に並べる。1 つの Issue に Pull Request が複数あれば（設計だけの Pull Request と実装など）、先に当たるものを Issue の状態にする。
// look は、人が見る設計があり、初めから開くもの
const STATES = [
  { state: "unseen", tone: "waiting", look: true },
  { state: "changed", tone: "waiting", look: true },
  { state: "unavailable", tone: "failed", look: false },
  { state: "same", tone: "done", look: false },
  { state: "none", tone: "neutral", look: false },
] as const satisfies readonly { state: string; tone: Tone; look: boolean }[];
type State = (typeof STATES)[number];

function stateOf(row: DesignRow): State["state"] {
  if (row.state === "unavailable") return "unavailable";
  if (row.approved !== undefined) return row.state === "known" && row.changes.length > 0 ? "changed" : "same";
  return row.state === "known" && row.chapters.length + row.mocks.length > 0 ? "unseen" : "none";
}

type Group = { key: string; name: string; rows: DesignRow[]; state: State };

/** Issue ごとにまとめた行。Issue の分からない Pull Request は、それだけで 1 件にする */
function groupsOf(rows: readonly DesignRow[], { tracker }: Approval, t: Translator): Group[] {
  const byIssue = new Map<string, DesignRow[]>();
  for (const row of rows) {
    const key = row.issue === null ? `pr:${row.pr}` : `issue:${row.issue}`;
    byIssue.set(key, [...(byIssue.get(key) ?? []), row]);
  }
  return [...byIssue].map(([key, found]) => {
    const { issue, pr } = found[0]!;
    const ref = issue === null ? t("screens.approvalDetail.designs.pull", { number: String(pr) }) : issueRefText(issue, tracker ?? null);
    const title = found.find((row) => row.title !== null)?.title;
    const states = found.map(stateOf);
    return { key, name: title == null ? ref : `${ref} ${title}`, rows: found, state: STATES.find(({ state }) => states.includes(state))! };
  });
}

const isReleaseCategory = ({ gate }: Approval): boolean => APPROVAL_CATEGORIES[gate] === "release";

/** 却下の理由に「#41: 直す所」と書くと、その Issue を直してからもう一度承認を求めるか。Issue ごとのマージの承認と、項目を知らせない前の版の NDF ではしない */
export const asksIssueFix = (approval: Approval): boolean => isReleaseCategory(approval) && approval.gate !== "merge" && approval.material?.designs !== undefined;

/** 要点の先頭に出す、確認する設計のある Issue の数。設計・リリース承認でないか、項目を知らせない前の版なら null */
export function lookPointOf(approval: Approval, t: Translator): string | null {
  const rows = approval.material?.designs;
  if (!isReleaseCategory(approval) || rows === undefined || rows.length === 0) return null;
  const groups = groupsOf(rows, approval, t);
  const total = String(groups.length);
  const count = groups.filter(({ state }) => state.look).length;
  return count === 0 ? t("local.outline.points.noDesigns", { total }) : t("local.outline.points.designs", { total, count });
}

/** 差分の頭のファイルの名前の行を除く。名前は見出しに出している */
const hunksOf = (diff: string): string => diff.slice(Math.max(0, diff.search(/^@@ /m)));

/** 承認の後に変わったファイル 1 つ。画像は承認したときと今を並べ、ほかは差分で示す */
function ChangedFile({ change, approved, pr, projectId }: { change: Change; approved: Approved; pr: number; projectId: string }) {
  const { t } = useI18n();
  const { path, removed, diff, url } = change;
  // 承認したときのファイルは、承認した設計の Pull Request の版で開く
  const approvedPr = Number(/\/pull\/(\d+)$/.exec(approved.pull)?.[1] ?? pr);
  const before = { path, screen: t("screens.approvalDetail.designs.before"), url: url.replace(/\/blob\/[^/]+\//, `/blob/${approved.commit}/`) };
  const now = { path, screen: t("screens.approvalDetail.designs.now"), url };
  return (
    <section data-change={path}>
      <h4>{removed ? t("screens.approvalDetail.designs.removed", { path }) : path}</h4>
      {imageTypeOf(path) !== null ? (
        <ul className="nd-mocks nd-mock-pair">
          {/* 承認の後に足した画像には、承認したときの画像が無い */}
          {/^new file mode /m.test(diff) ? null : <MockImage projectId={projectId} pr={approvedPr} mock={before} />}
          {removed ? null : <MockImage projectId={projectId} pr={pr} mock={now} />}
        </ul>
      ) : (
        <>
          <div className="nd-scroll nd-code nd-design-diff" tabIndex={0}>
            <pre data-diff="">
              <DiffText text={hunksOf(diff)} />
            </pre>
          </div>
          <DocumentLink projectId={projectId} pr={removed ? approvedPr : pr} path={path} url={url}>
            {t("screens.approvalDetail.designs.open", { path })}
          </DocumentLink>
        </>
      )}
    </section>
  );
}

/** Pull Request 1 つの中身。無いこと・変わっていないこと・取得できなかったことを、文で分ける */
function RowBody({ row, approval }: { row: DesignRow; approval: Approval }) {
  const { t } = useI18n();
  const state = stateOf(row);
  if (row.state === "unavailable") {
    return (
      <>
        <p><UrlText text={t("screens.approvalDetail.designs.unavailable", { reason: row.reason })} /></p>
        {approval.gate === "merge" ? null : <p>{t("screens.approvalDetail.designs.seePulls")}</p>}
      </>
    );
  }
  if (state === "same") return <p>{t("screens.approvalDetail.designs.same")}</p>;
  if (state === "none") return <p><UrlText text={t("screens.approvalDetail.designs.none", { detail: row.detail ?? t("screens.approvalDetail.told.noneShort") })} /></p>;
  if (row.state === "none") return null;
  const { approved, changes, detail, pr } = row;
  if (approved === undefined) {
    return (
      <>
        <Files row={row} projectId={approval.project_id} chaptersKey="screens.approvalDetail.designs.changedChapters" />
        {detail === undefined ? null : <p className="nd-note"><UrlText text={t("screens.approvalDetail.designs.noChapters", { detail })} /></p>}
      </>
    );
  }
  return (
    <>
      <p>{t("screens.approvalDetail.designs.sinceApproval")}</p>
      {changes.map((change) => (
        <ChangedFile key={change.path} change={change} approved={approved} pr={pr} projectId={approval.project_id} />
      ))}
    </>
  );
}

/** Issue ごとの設計書とモックの節。区分がリリースの承認だけに出す。項目を知らせない前の版の NDF では、対応していないことを出す（変更が無いと読ませない）。nested は、ほかの見出しの中に置くか */
export function IssueDesigns({ approval, heading, nested = false }: { approval: Approval; heading: RefObject<HTMLHeadingElement | null>; nested?: boolean }) {
  const { t } = useI18n();
  const Title = nested ? "h4" : "h3";
  const key = `${approval.approval_id}/${approval.material_digest}`;
  const [folds, fold] = useKeptFolds(key);
  const place = useReturnPlace<HTMLElement>(key);
  if (!isReleaseCategory(approval)) return null;
  const rows = approval.material?.designs;
  const groups = rows === undefined ? [] : groupsOf(rows, approval, t);
  const tally = STATES.map(({ state }) => ({ state, count: groups.filter((group) => group.state.state === state).length })).filter(({ count }) => count > 0);
  return (
    <section data-part="issue-designs" {...place}>
      <Title ref={heading} tabIndex={-1}>
        {t("screens.approvalDetail.designs.perIssue")}
      </Title>
      {groups.length > 0 ? (
        <p className="nd-note">{tally.map(({ state, count }) => t("screens.approvalDetail.designs.counted", { label: t(`screens.approvalDetail.designs.states.${state}`), count })).join(" / ")}</p>
      ) : (
        <p className="nd-note" data-item="designs" data-told={rows === undefined ? "unsupported" : "none"}>
          {t(rows === undefined ? "screens.approvalDetail.told.unsupported" : "screens.approvalDetail.told.noneShort")}
        </p>
      )}
      {groups.map(({ key: name, name: title, rows: found, state: { state, tone, look } }) => {
        const open = folds[name] ?? look;
        return (
          <details
            key={name}
            className="nd-design-issue"
            data-issue={name}
            data-design={state}
            open={open}
            onToggle={(event) => {
              if (event.currentTarget.open !== open) fold(name, event.currentTarget.open);
            }}
          >
            <summary>
              <span>{title}</span>
              <StatusBadge tone={tone} labelKey={`screens.approvalDetail.designs.states.${state}`} />
            </summary>
            {/* 閉じた Issue の画像は読まない */}
            {open
              ? found.map((row) => (
                  <div key={row.pr}>
                    {found.length === 1 ? null : <p className="nd-note">{t("screens.approvalDetail.designs.pull", { number: String(row.pr) })}</p>}
                    <RowBody row={row} approval={approval} />
                  </div>
                ))
              : null}
          </details>
        );
      })}
    </section>
  );
}
