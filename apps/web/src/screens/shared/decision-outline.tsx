import {
  mockPathsOf,
  mockTargetOf,
} from "@nd-factory/contracts/relay-rules";
import { VERIFY_WORDS } from "@nd-factory/contracts/rows/decisions";
import { useRef } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey, Translator } from "../../i18n/translate.ts";
import { documentsPath } from "../../routes/route-table.ts";
import {
  issueRefText,
  issueUrl,
  type RefRepo,
  RefRepoContext,
} from "../../ui/github-ref.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { UrlText, urlParts } from "../../ui/url-text.tsx";
import {
  type Approval,
  issueOf,
  pullDocumentsPath,
  refRepoOf,
} from "./approval-material.tsx";
import { approvalTitle } from "./approval-title.ts";
import { type Ask, AskText, EvidenceLink, NoLinkNote } from "./ask-material.tsx";
import { DesignMaterial } from "./design-material.tsx";
import { DocumentContent, type ShownEvidence } from "./document-content.tsx";
import { MaterialLink, openableUrl, refHref } from "./material-link.tsx";
import { asksIssueFix, IssueDesigns, lookPointOf } from "./release-designs.tsx";
import { isDoneAsk, verifyWordKeys } from "./verify-material.tsx";

// 承認と問い合わせを、人が上から読むだけで判断できる同じ並びで出す（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1488）。
// 並びは、決めること・推す回答と理由・要点・選ぶとどうなるか・読む資料の 5 つ。取り次ぎの資料があればそれから、無ければ元の資料から組む。
// 元の資料の残り（変わる動作・確認結果・差分など）は、この 5 つと重なるものを除いて後に出す

/** 読む資料 1 件。href は資料の URL、to はこのページの中の行き先。どちらも無ければリンクにせず、content があれば理由と抜粋を出す。
 * content は取り次ぎの資料が持つ中身（#1506）か、開くリンクの無い根拠、excerptAt は元の質問の根拠のうち、抜粋を持つものの位置（「根拠」のタブで開く） */
type OutlineDocument = {
  readonly title: string;
  readonly note: string | null;
  readonly href: string | null;
  readonly to: string | null;
  readonly content?: ShownEvidence;
  readonly excerptAt?: number;
};

/** 5 つの並び。heading は決めることと違うときだけ出す見出し。decide は、枠の見出しが同じ文を出しているときだけ null（同じ文を 2 回出さない） */
export type Outline = {
  readonly heading: string | null;
  readonly decide: string | null;
  readonly recommendation: {
    readonly option: string | null;
    readonly reason: string;
  } | null;
  readonly points: readonly string[];
  readonly options: readonly {
    readonly label: string;
    readonly description: string;
  }[];
  readonly documents: readonly OutlineDocument[];
};

/**
 * 文の中の Markdown の記号を除く。コードの印（`）・強調（** と __）・見出しの #・リンクの [文](URL) は文だけにする。
 * 人が読む所に記号をそのまま出さないため。URL の中の記号は、行き先が変わるので残す @internal
 */
export function plainText(text: string): string {
  const unmarked = text
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
    .replace(/`+/g, "");
  return urlParts(unmarked)
    .map((part) =>
      typeof part === "string" ? part.replace(/\*\*|__/g, "") : part.url,
    )
    .join("")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .trim();
}

const DECIDE_KEYS: Record<Approval["gate"], MessageKey> = {
  requirement: "local.outline.decideBy.requirement",
  design: "local.outline.decideBy.design",
  merge: "local.outline.decideBy.merge",
  release: "local.outline.decideBy.release",
  release_pull: "local.outline.decideBy.releasePull",
  other: "local.outline.decideBy.other",
  issue_request: "local.outline.decideBy.issueRequest",
  ask: "local.outline.decideBy.other",
  verify: "local.outline.decideBy.verify",
};

type Material = NonNullable<Approval["material"]>;

/** 承認の要点。確認結果を数で短く言い、詳しい中身は後の資料に任せる */
function runPoints(material: Material | null, t: Translator): string[] {
  if (material === null) return [];
  const {
    criteria,
    ci,
    design_review: review,
    unverified,
    rollback,
    user_impact: impact,
  } = material;
  return [
    ...(impact?.state === "known" && impact.features.length > 0
      ? [t("local.outline.points.features", { count: impact.features.length })]
      : []),
    ...(impact?.state === "known" && impact.fixes.length > 0
      ? [t("local.outline.points.fixes", { count: impact.fixes.length })]
      : []),
    ...(criteria?.state === "known" && criteria.items.length > 0
      ? [
          t("local.outline.points.criteria", {
            met: criteria.items.filter((c) => c.met).length,
            total: criteria.items.length,
          }),
        ]
      : []),
    ...(ci?.state === "known"
      ? [t(`local.outline.points.ci.${ci.result}`)]
      : []),
    ...(review === null || review === undefined
      ? []
      : [
          review.skipped === null
            ? t("local.outline.points.review", {
                rounds: review.rounds ?? 0,
                count: review.findings.length,
              })
            : t("local.outline.points.reviewSkipped"),
        ]),
    ...(unverified !== undefined &&
    unverified.state !== "none" &&
    unverified.items.length > 0
      ? [
          t("local.outline.points.unverified", {
            count: unverified.items.length,
          }),
        ]
      : []),
    ...(material.merge !== null && material.merge.risks.length > 0
      ? [
          t("local.outline.points.risks", {
            count: material.merge.risks.length,
          }),
        ]
      : []),
    ...(rollback?.state === "known"
      ? [t("local.outline.points.rollback", { minutes: rollback.minutes })]
      : []),
  ].slice(0, 5);
}

/** 設計の承認の要点。何のために・変えないこと・あわせて決めること。決めることを見落とさないよう、数で切らない */
function designPoints({ purpose, unchanged = [], decisions = [] }: Material, t: Translator): string[] {
  return [
    ...(purpose === undefined ? [] : [t("local.outline.points.purpose", { purpose })]),
    ...unchanged.map((text) => t("local.outline.points.unchanged", { text })),
    ...decisions.map(({ decide, recommendation, reason }) => t("local.outline.points.decision", { decide, recommendation, reason })),
  ];
}

/** 設計の Pull Request が変えたモックを並べる数。残りは「この Pull Request の文書を読む」から開く */
const PULL_MOCKS_MAX = 5;

/** 設計の Pull Request が変えたモック。文書ビューアで、その版を描かれた形で開く（#1698） */
function pullMocks(approval: Approval, t: Translator): OutlineDocument[] {
  return mockPathsOf(approval.material?.diff ?? "")
    .slice(0, PULL_MOCKS_MAX)
    .flatMap((path) => {
      const to = pullDocumentsPath(approval, path);
      return to === null
        ? []
        : [
            {
              title: t("local.outline.documents.mock", { path }),
              note: t("local.outline.documents.mockStill"),
              href: null,
              to,
            },
          ];
    });
}

/** 取り次ぎの資料の読む資料。モックは共有文書を開いて先頭に出し、ほかは GitHub で開く。モックが無い設計は、無いことと理由を先頭に出す（#1698） */
function relayDocuments(
  relay: NonNullable<Approval["relay"]>,
  t: Translator,
  { repo, redmine }: RefRepo,
): OutlineDocument[] {
  const mocksFirst = [
    ...relay.evidence.filter((e) => e.kind === "mock"),
    ...relay.evidence.filter((e) => e.kind !== "mock"),
  ];
  const documents = mocksFirst.map((e) => {
    const mock = e.kind === "mock" ? mockTargetOf(e.ref) : null;
    return {
      title: e.title ?? e.ref,
      note: e.note,
      // 中身（content）を持つ資料は、nd ランタイムがリンクも決めている。url が null なら GitHub に無いもの（Redmine のチケット）なので、ref から補わない（#2358）
      href:
        openableUrl(e.url) ??
        (e.content === undefined ? refHref(e.kind, e.ref, repo, redmine) : null),
      to:
        mock === null ? null : documentsPath(mock.project_id, { doc: mock.doc }),
      content: e,
    };
  });
  return relay.no_mock === undefined
    ? documents
    : [
        {
          title: t("local.outline.documents.noMock"),
          note: relay.no_mock,
          href: null,
          to: null,
        },
        ...documents,
      ];
}

/** 承認の読む資料。設計のモック・Pull Request・その版の文書・Issue の順 */
function runDocuments(approval: Approval, t: Translator): OutlineDocument[] {
  const pr = approval.pull_request;
  const redmine = approval.tracker ?? null;
  const [, number] = /\/pull\/(\d+)$/.exec(pr?.url ?? "") ?? [];
  const title = approval.pull_titles.find(
    (p) => String(p.number) === number,
  )?.title;
  const documents = pullDocumentsPath(approval);
  return [
    // モックの項目があれば、そちらが並べる
    ...(approval.material?.designs === undefined ? pullMocks(approval, t) : []),
    ...(pr === null || number === undefined
      ? []
      : [
          {
            title: t("local.outline.documents.pull", { number }),
            note: title ?? null,
            href: pr.url,
            to: null,
          },
        ]),
    ...(documents === null
      ? []
      : [
          {
            title: t("screens.approvalDetail.items.readDocuments"),
            note: null,
            href: null,
            to: documents,
          },
        ]),
    // 依頼の Issue は番号の種類が決まっているので、管理先のリンクにする
    ...approval.issues.map((ref) => {
      const { repository, number } = issueOf(ref);
      return {
        title: t("local.outline.documents.issue", {
          ref: redmine === null ? ref : issueRefText(number, redmine),
        }),
        note: null,
        href: issueUrl(repository, number, redmine),
        to: null,
      };
    }),
  ];
}

/** 承認の選択肢。回答のボタンと同じ名前で、選ぶと起きることを添える */
function runOptions(approval: Approval, t: Translator): Outline["options"] {
  if (approval.gate === "issue_request") {
    return [
      {
        label: t("screens.approvalDetail.actions.createIssue"),
        description: t("local.outline.effects.issueCreate"),
      },
      {
        label: t("screens.approvalDetail.actions.skipIssue"),
        description: t("local.outline.effects.issueSkip"),
      },
    ];
  }
  // Issue ごとの直しを頼める承認では、却下の説明に書き方を添える
  const fix = asksIssueFix(approval) ? "Fix" : "";
  const kind =
    approval.gate === "requirement" || approval.gate === "design"
      ? approval.gate
      : approval.gate === "release"
        ? "release"
        : approval.gate === "merge" || approval.gate === "release_pull"
          ? "merge"
          : "other";
  return [
    {
      label: t("screens.approvalDetail.words.approved"),
      description: t(`local.outline.effects.${kind}Approve`),
    },
    {
      label: t(kind === "design" ? "screens.approvalDetail.words.design_changes" : "screens.approvalDetail.words.request_changes"),
      description: t(kind === "release" || kind === "merge" ? `local.outline.effects.${kind}Reject${fix}` : `local.outline.effects.${kind}Reject`),
    },
  ];
}

/** 元の資料から組む 5 つ。取り次ぎの資料が無いときに使う */
function originalOutline(
  approval: Approval,
  t: Translator,
  { repo, redmine }: RefRepo,
): Omit<Outline, "heading"> {
  const { material } = approval;
  const ask = material?.ask;
  if (ask !== undefined) {
    return {
      decide: ask.question,
      recommendation: ask.recommendation,
      points: [ask.blocked, ...ask.findings],
      options: ask.options.map((o) => ({
        label: o.label,
        description: o.changes,
      })),
      documents: ask.evidence.map((e, index) => {
        const href = openableUrl(e.url) ?? refHref(e.kind, e.ref, repo, redmine);
        return {
          title: e.ref,
          note: e.note,
          href,
          to: null,
          ...(href === null ? { content: e } : e.excerpt === "" ? {} : { excerptAt: index }),
        };
      }),
    };
  }
  const verify = material?.verify;
  if (verify !== undefined) {
    // 対象は Issue と決まっているので、裸の番号でも管理先のリンクにする
    const target = Number(verify.target.ref.slice(1));
    const doneAsk = isDoneAsk(verify);
    const wordKeys = verifyWordKeys(verify);
    return {
      decide: t(DECIDE_KEYS.verify),
      recommendation: null,
      points: [verify.purpose, verify.why_you, verify.cost],
      options: VERIFY_WORDS.filter((word) => word !== "different" || !doneAsk).map((word) => ({
        label: t(wordKeys[word]),
        description: t(word === "as_expected" && doneAsk ? "local.verify.doneEffect" : `local.outline.effects.verify.${word}`),
      })),
      documents: [
        {
          title: `${issueRefText(target, redmine)} ${verify.target.title}`,
          note: verify.target.version,
          href: issueUrl(repo, target, redmine),
          to: null,
        },
      ],
    };
  }
  return {
    decide: t(approval.gate === "release" && material?.designs !== undefined ? "local.outline.decideBy.designRelease" : DECIDE_KEYS[approval.gate]),
    recommendation:
      material?.recommendation === undefined
        ? null
        : { option: null, reason: material.recommendation },
    points: [...(approval.gate === "design" && material !== null ? designPoints(material, t) : []), ...runPoints(material, t)],
    options: runOptions(approval, t),
    documents: runDocuments(approval, t),
  };
}

/**
 * 依頼 1 件の 5 つの並び。取り次ぎの資料があればそれから組み、前の版の資料（決めることと要点が無い）はタイトルと要約で埋める。
 * titled は、フロントの枠が依頼のタイトルをもう出しているか（「承認待ち・問い合わせ」の詳細）。出していれば、見出しに依頼のタイトルを繰り返さない @internal
 */
export function outlineOf(
  approval: Approval,
  t: Translator,
  titled = false,
): Outline {
  const repo = refRepoOf(approval);
  const { relay } = approval;
  const body: Omit<Outline, "heading"> =
    relay === null
      ? originalOutline(approval, t, repo)
      : {
          decide: relay.decide ?? relay.title,
          recommendation: relay.recommendation,
          points:
            relay.points ??
            (relay.summary === undefined ? [] : [relay.summary]),
          options: relay.options,
          documents: relayDocuments(relay, t, repo),
        };
  // 見出しは、決めることや枠が出したタイトルと同じ文なら出さない（同じ文を 1 つのページに 2 回出さない）
  const shown = [body.decide ?? "", ...(titled ? [approval.title] : [])].map(
    plainText,
  );
  const found =
    [relay?.title, titled ? undefined : approval.title].find(
      (text) => text !== undefined && !shown.includes(plainText(text)),
    ) ?? null;
  // 承認を取り直す依頼は、枠がタイトルを出していなければ、見出しをいつも出して頭に印を付ける
  const marked = !titled && approval.reasked === true;
  const heading = marked
    ? approvalTitle({ title: found ?? approval.title, reasked: true }, t)
    : found;
  const decide =
    (titled || (marked && found === null)) &&
    body.decide !== null &&
    plainText(body.decide) === plainText(approval.title)
      ? null
      : body.decide;
  return { ...body, decide, heading };
}

/** 読む資料 1 行。リンクは文中のリンクと違い、押せる大きさにする（並んだリンクを押し分けられるように） */
function DocumentLine({ document }: { document: OutlineDocument }) {
  const { t } = useI18n();
  const title = plainText(document.title);
  const link =
    document.href !== null ? (
      <MaterialLink url={document.href}>{title}</MaterialLink>
    ) : document.to !== null ? (
      <Link to={document.to}>
        {title}
      </Link>
    ) : (
      <span>{title}</span>
    );
  return (
    <li data-document="">
      {link}
      {document.note === null ? null : (
        <span className="nd-note">
          （<UrlText text={plainText(document.note)} />）
        </span>
      )}
      {document.excerptAt === undefined ? null : (
        <p>
          <EvidenceLink index={document.excerptAt}>
            {t("local.outline.documents.excerpt")}
          </EvidenceLink>
        </p>
      )}
      {document.content === undefined ? null : (
        <>
          {document.href === null && document.to === null && document.content.content?.kind !== "unavailable" ? <NoLinkNote evidence={document.content} /> : null}
          <DocumentContent evidence={{ ...document.content, url: document.href }} />
        </>
      )}
    </li>
  );
}

/** 文。記号を除き、URL（#2601）と、PR と Issue の参照をリンクにする。元の質問の文は、根拠の場所も根拠を開くリンクにする（#1153） */
function Text({ text, ask }: { text: string; ask: Ask | null }) {
  const plain = plainText(text);
  return ask === null ? (
    <UrlText text={plain} />
  ) : (
    <AskText text={plain} ask={ask} />
  );
}

/** 取り次ぎの資料をだれが作ったか。作った役の値が無い前の資料は、オーガナイザーの文にする（#3179） */
function RelayFrom({ by }: { by: Approval["relay_by"] }) {
  const { t } = useI18n();
  return (
    <p className="nd-note" data-part="relay-from">
      {t(`local.relay.from.${by === "butler" ? "butler" : "organizer"}`)}
    </p>
  );
}

/** 5 つの並び。中身の無い節（推す回答の無い検証依頼・要点や読む資料の無いもの）は節ごと出さない */
export function DecisionOutline({
  approval,
  titled = false,
}: {
  approval: Approval;
  titled?: boolean;
}) {
  const { t } = useI18n();
  const outline = outlineOf(approval, t, titled);
  const { relay } = approval;
  const reask = approval.material?.merge?.reask ?? "";
  // 直していない依頼と、直しの番号を返さない版の NDF の依頼には出さない
  const revision = (approval.material?.ask ?? approval.material?.verify)?.revision ?? 0;
  const designs = useRef<HTMLHeadingElement>(null);
  const look = lookPointOf(approval, t);
  const recommended = outline.recommendation?.option ?? null;
  const ask = relay === null ? (approval.material?.ask ?? null) : null;
  return (
    <RefRepoContext value={refRepoOf(approval)}>
      <section
        data-part="outline"
        {...(relay === null ? {} : { "data-relay": "", lang: relay.language })}
      >
        {relay === null ? null : (
          <RelayFrom by={approval.relay_by} />
        )}
        {outline.heading === null ? null : (
          <h2>{plainText(outline.heading)}</h2>
        )}
        {revision === 0 ? null : (
          <p className="nd-note" data-part="revision">
            {t("local.outline.revision", { number: revision })}
          </p>
        )}
        {reask === "" ? null : (
          <section data-part="reask">
            <h3>{t("screens.approvalDetail.items.reask")}</h3>
            <p>
              <UrlText text={reask} />
            </p>
          </section>
        )}
        {outline.decide === null ? null : (
          <section data-outline="decide">
            <h3>{t("local.outline.decide")}</h3>
            <p>
              <Text text={outline.decide} ask={ask} />
            </p>
          </section>
        )}
        {outline.recommendation === null ? null : (
          <section data-outline="recommendation">
            <h3>{t("local.outline.recommendation")}</h3>
            <p>
              {recommended === null ? null : (
                <>
                  <strong>{plainText(recommended)}</strong>{" "}
                </>
              )}
              <Text text={outline.recommendation.reason} ask={ask} />
            </p>
          </section>
        )}
        {outline.points.length === 0 && look === null ? null : (
          <section data-outline="points">
            <h3>{t("local.outline.points.title")}</h3>
            <ul>
              {look === null ? null : (
                <li>
                  <button
                    type="button"
                    className="nd-design-jump"
                    onClick={() => {
                      designs.current?.scrollIntoView?.();
                      designs.current?.focus({ preventScroll: true });
                    }}
                  >
                    {look}
                  </button>
                </li>
              )}
              {outline.points.map((point, index) => (
                <li key={index}>
                  <Text text={point} ask={ask} />
                </li>
              ))}
            </ul>
          </section>
        )}
        <section data-outline="options">
          <h3>{t("local.outline.options")}</h3>
          <ul>
            {outline.options.map((option) => (
              <li key={option.label} data-outline-option={option.label}>
                <strong>{plainText(option.label)}</strong>
                {option.label === recommended ? (
                  <>
                    {" "}
                    <StatusBadge tone="done" labelKey="local.ask.recommended" />
                  </>
                ) : null}
                <br />
                {/* 決まった文の「#41」は書き方の例で、参照ではない。取り次ぎと質問の文だけをリンクにする */}
                {relay === null && ask === null ? option.description : <Text text={option.description} ask={ask} />}
              </li>
            ))}
          </ul>
        </section>
        <DesignMaterial approval={approval} />
        <IssueDesigns key={approval.material_digest} approval={approval} heading={designs} />
        {outline.documents.length === 0 ? null : (
          <section data-outline="documents">
            <h3>{t("local.outline.documents.title")}</h3>
            <ol>
              {outline.documents.map((document, index) => (
                <DocumentLine key={index} document={document} />
              ))}
            </ol>
          </section>
        )}
      </section>
    </RefRepoContext>
  );
}
