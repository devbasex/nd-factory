import { APPROVAL_CATEGORIES, type RequestBrief } from "@nd-factory/contracts/rows/decisions";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { CopyButton } from "../../ui/copy-button.tsx";
import { DetailList } from "../../ui/detail-list.tsx";
import { issueRefText, issueUrl } from "../../ui/github-ref.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { UrlText } from "../../ui/url-text.tsx";
import { questionIdOf } from "./approval-ask.tsx";
import { type Approval, refRepoOf } from "./approval-material.tsx";
import { MaterialLink, openableUrl } from "./material-link.tsx";
import { fieldLabel } from "./truncated-note.tsx";

// 依頼の前置き（NDF が依頼に足した項目）から組む、資料の先頭（docs/nd-factory/detail/decisions.md の「前置きを持つ依頼の先頭」、#3879）。
// 題の下の小さな欄（頼んでいること・対象・対象の版・依頼の ID）と、直した経緯を持つ

type Target = { readonly title: string; readonly version: string | null; readonly href: string | null };

export type DecisionHead = {
  readonly asksFor: NonNullable<RequestBrief["asks_for"]>;
  readonly target: Target | null;
  readonly id: string | null;
  readonly premise: string | null;
  readonly problem: string | null;
  readonly toDecide: string | null;
  readonly background: string | null;
  readonly happensNext: string | null;
  readonly revisions: NonNullable<RequestBrief["revisions"]>;
  /** 上限で切った、ここに出す項目の NDF での名前 */
  readonly truncated: readonly string[];
};

function targetOf(approval: Approval): Target | null {
  const { relay, material } = approval;
  const brief = material?.brief?.target;
  const verify = material?.verify?.target;
  // 検証依頼の対象は Issue と決まっているので、番号を添えて管理先のリンクにする。別のリポジトリの Issue だけが URL を持つ
  if (relay?.target === undefined && verify !== undefined) {
    const { repo, redmine } = refRepoOf(approval);
    const number = Number(verify.ref.slice(1));
    return { title: `${issueRefText(number, redmine)} ${verify.title}`, version: verify.version, href: openableUrl(brief?.url ?? null) ?? issueUrl(repo, number, redmine) };
  }
  const target = relay?.target ?? brief;
  return target === undefined ? null : { title: target.title, version: target.version ?? null, href: openableUrl(target.url ?? null) };
}

/**
 * 前置きから組む先頭。前提・課題・決めたいことのどれも持たない依頼と取り次ぎの資料では null で、前の並びのまま出す。
 * 前の版の NDF も背景や対象は持つので、この 3 つで見分ける。要点などから推し量って埋めない
 */
export function headOf(approval: Approval): DecisionHead | null {
  const { relay, material, gate } = approval;
  const brief = material?.brief;
  const source = relay ?? brief;
  if (source === undefined || (source.premise ?? source.problem ?? source.to_decide) === undefined) return null;
  return {
    asksFor: material?.verify !== undefined ? "work" : (brief?.asks_for ?? (APPROVAL_CATEGORIES[gate] === null ? "choice" : "approval")),
    target: targetOf(approval),
    id: brief?.short_id ?? questionIdOf(approval),
    premise: source.premise ?? brief?.premise ?? null,
    problem: source.problem ?? brief?.problem ?? null,
    toDecide: source.to_decide ?? brief?.to_decide ?? null,
    background: brief?.background ?? null,
    happensNext: brief?.happens_next ?? null,
    revisions: brief?.revisions ?? [],
    truncated: (brief?.truncated ?? []).filter((name) => relay === null || !(name in relay)),
  };
}

// NDF は、前置きを読まないフロントのために、同じ中身を「見出し: 文」の行にして、分かったことの先頭と検証依頼の目的にも写す
const COPIED = /^(前提|課題|決めたいこと|頼んでいること|対象|すぐ起きること|依頼の ID): /;

/** 要点のうち、先頭に出した中身と重なるものを除いたもの。NDF が写した行は先頭に続けて並ぶので、続く間だけを見る */
export function pointsAfter({ problem }: DecisionHead, points: readonly string[]): string[] {
  const own = points.filter((point) => point !== problem);
  const start = own.findIndex((point) => !COPIED.test(point));
  return start === -1 ? [] : own.slice(start);
}

/** 題の下の小さな欄。長い題でもスマートフォンで開いた時点で読めるよう、頼んでいることと対象を先に置く */
export function HeadFacts({ head: { asksFor, target, id } }: { head: DecisionHead }) {
  const { t } = useI18n();
  return (
    <div className="nd-head-facts" data-part="head-facts">
      <DetailList
        items={[
          { name: t("local.outline.head.asksFor"), value: t(`local.outline.head.asks.${asksFor}`) },
          ...(target === null ? [] : [{ name: t("local.outline.head.target"), value: target.href === null ? <UrlText text={target.title} /> : <MaterialLink url={target.href}>{target.title}</MaterialLink> }]),
          ...(target?.version == null ? [] : [{ name: t("local.outline.head.version"), value: target.version }]),
          ...(id === null ? [] : [{ name: t("local.outline.head.id"), value: <CopyButton text={id} shown={id} labelKey="local.outline.head.copyId" values={{ id }} /> }]),
        ]}
      />
    </div>
  );
}

function Revision({ revision: { at, reason, fields } }: { revision: DecisionHead["revisions"][number] }) {
  const { t } = useI18n();
  return (
    <p>
      <TimeText iso={at} mode="absolute" /> <UrlText text={reason} />
      {fields.length === 0 ? null : (
        <>
          <br />
          <span className="nd-note">{t("local.outline.head.revisedFields", { names: fields.map((name) => fieldLabel(name, t)).join(", ") })}</span>
        </>
      )}
    </p>
  );
}

/** 直した経緯。最新の 1 回だけを開いて出し、それより前は畳む。経緯が届いていない直しは、直しの番号だけを出す */
export function HeadRevisions({ head: { revisions }, number }: { head: DecisionHead; number: number }) {
  const { t } = useI18n();
  const [latest, ...before] = revisions.toReversed();
  const count = number === 0 ? revisions.length : number;
  if (count === 0) return null;
  const note = (
    <p className="nd-note" data-part="revision">
      {t("local.outline.revision", { number: count })}
    </p>
  );
  if (latest === undefined) return note;
  return (
    <section data-part="revisions">
      <h3>{t("local.outline.head.revisions")}</h3>
      {note}
      <Revision revision={latest} />
      {before.length === 0 ? null : (
        <details>
          <summary>{t("local.outline.head.earlier", { count: before.length })}</summary>
          {before.map((revision, index) => (
            <Revision key={index} revision={revision} />
          ))}
        </details>
      )}
    </section>
  );
}

/** 頼んだことの直後に起きることの前に付ける文。承認の行の文は選択肢ごとに書いてあるので付けない */
export const nextLabelOf = ({ material }: Approval, { asksFor }: DecisionHead): MessageKey | null =>
  material?.ask === undefined ? null : asksFor === "approval" ? "local.outline.head.afterApproval" : "local.outline.head.afterAnswer";
