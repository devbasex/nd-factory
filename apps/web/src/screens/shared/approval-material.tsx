import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { documentsPath } from "../../routes/route-table.ts";
import { DetailList } from "../../ui/detail-list.tsx";
import { DocumentBody } from "../../ui/document-body.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { AskMaterial } from "./ask-material.tsx";
import { DiffText } from "./diff-text.tsx";

// 承認資料の中身（docs/nd-factory/detail/decisions.md の「承認資料」）。承認の詳細（R6）と、会話の横のパネル（R17）が同じものを出す。
// 並びは、判断すること・変わる動作・影響する範囲・未確認のこと・元に戻す方法・関連する資料。差分と確認結果は別の見出しに分ける

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "approvals.get" }>;
export type Approval = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type RunMaterial = NonNullable<Approval["material"]>;

export const GATE_KEYS: Record<Approval["gate"], MessageKey> = {
  design: "screens.approvals.kinds.design",
  merge: "screens.approvals.kinds.merge",
  other: "screens.approvals.kinds.other",
  issue_request: "screens.approvals.kinds.issueRequest",
  release: "screens.approvals.kinds.release",
  ask: "screens.approvals.kinds.ask",
};

const DECIDE_KEYS: Record<Exclude<Approval["gate"], "issue_request">, MessageKey> = {
  design: "screens.approvalDetail.decide.design",
  merge: "screens.approvalDetail.decide.merge",
  other: "screens.approvalDetail.decide.other",
  release: "screens.approvalDetail.decide.release",
  ask: "screens.approvalDetail.decide.ask",
};

const CI_KEYS: Record<NonNullable<NonNullable<Approval["pull_request"]>["github"]>["ci"], MessageKey> = {
  success: "screens.approvalDetail.ci.success",
  failure: "screens.approvalDetail.ci.failure",
  pending: "screens.approvalDetail.ci.pending",
  none: "screens.approvalDetail.ci.none",
};

const TOLD_CI_KEYS = {
  passed: "screens.approvalDetail.ci.success",
  failed: "screens.approvalDetail.ci.failure",
  running: "screens.approvalDetail.ci.pending",
} as const;

// owner/name#N を、課題の番号と GitHub の行き先に分ける
export const issueOf = (ref: string) => {
  const [repository = "", number = ""] = ref.split("#");
  return { ref, repository, number: Number(number), href: `https://github.com/${repository}/issues/${number}` };
};

function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="nd-inline" href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

// URL だけの行はリンクにする。残っているのは API が確かめた GitHub の URL だけで、ほかの文は文字のまま出す
const lineOf = (line: string): ReactNode => (/^https:\/\/github\.com\/\S+$/.test(line) ? <External href={line}>{line}</External> : line);

function Lines({ lines }: { lines: readonly string[] }) {
  return (
    <ul>
      {lines.map((line, index) => (
        <li key={index}>{lineOf(line)}</li>
      ))}
    </ul>
  );
}

// ---- NDF が項目ごとに知らせる状態 ----

type Told = { state: "known" } | { state: "none"; detail: string } | { state: "unavailable"; reason: string };

/**
 * 値を持たない項目が、どう無いのか。「無し」「取れなかった」「この NDF は知らせない」を言い分ける。
 * 無いことを「問題なし」と見せないためである。値を持つ項目は null
 */
function useMissing(): (told: Told | undefined) => { kind: "unsupported" | "none" | "unavailable"; short: string; text: string } | null {
  const { t } = useI18n();
  return (told) => {
    if (told === undefined) return { kind: "unsupported", short: t("screens.approvalDetail.told.unsupported"), text: t("screens.approvalDetail.told.unsupported") };
    if (told.state === "none") return { kind: "none", short: t("screens.approvalDetail.told.noneShort"), text: t("screens.approvalDetail.told.none", { detail: told.detail }) };
    if (told.state === "unavailable") return { kind: "unavailable", short: t("screens.approvalDetail.told.unavailableShort"), text: t("screens.approvalDetail.told.unavailable", { reason: told.reason }) };
    return null;
  };
}

type Known<T> = Extract<NonNullable<T>, { state: "known" }>;

function ToldItem<T extends Told>({ name, told, children }: { name: string; told: T | undefined; children: (known: Known<T>) => ReactNode }) {
  const missing = useMissing()(told);
  return (
    <div data-item={name} data-told={missing?.kind ?? "known"}>
      {missing === null ? children(told as Known<T>) : <p className="nd-note">{missing.text}</p>}
    </div>
  );
}

// ---- 概要 ----

const AREAS = ["api", "data", "config"] as const;

function Unverified({ material }: { material: RunMaterial | null }) {
  const { t } = useI18n();
  const told = material?.unverified;
  const risks = material?.merge?.risks ?? [];
  // 取れなかったときも、NDF が見つけたものは出す
  const found = told === undefined || told.state === "none" ? [] : told.items;
  return (
    <section>
      <h3>{t("screens.approvalDetail.items.unverified")}</h3>
      <ToldItem name="unverified" told={told}>
        {() => null}
      </ToldItem>
      {found.length === 0 ? null : (
        <ul>
          {found.map((item, index) => (
            <li key={index}>
              {item.what}
              <br />
              <span className="nd-note">{t("screens.approvalDetail.items.unverifiedImpact", { impact: item.impact })}</span>
            </li>
          ))}
        </ul>
      )}
      {risks.length === 0 ? null : (
        <>
          <h4>{t("screens.approvalDetail.items.risks")}</h4>
          <Lines lines={risks} />
        </>
      )}
    </section>
  );
}

function ReleaseReason({ material }: { material: RunMaterial | null }) {
  const { t } = useI18n();
  return (
    <>
      <section>
        <h3>{t("screens.approvalDetail.items.userImpact")}</h3>
        <ToldItem name="user_impact" told={material?.user_impact}>
          {(impact) => (
            <DetailList
              items={[
                { name: t("screens.approvalDetail.items.features"), value: impact.features.length === 0 ? t("screens.approvalDetail.told.noneShort") : <Lines lines={impact.features} /> },
                { name: t("screens.approvalDetail.items.fixes"), value: impact.fixes.length === 0 ? t("screens.approvalDetail.told.noneShort") : <Lines lines={impact.fixes} /> },
                { name: t("screens.approvalDetail.items.compatibility"), value: impact.compatibility },
              ]}
            />
          )}
        </ToldItem>
      </section>
      <section>
        <h3>{t("screens.approvalDetail.items.levelReason")}</h3>
        <ToldItem name="level_reason" told={material?.level_reason}>
          {(reason) => <p>{reason.text}</p>}
        </ToldItem>
      </section>
    </>
  );
}

function ChangeReason({ material }: { material: RunMaterial | null }) {
  const { t } = useI18n();
  return (
    <>
      <section>
        <h3>{t("screens.approvalDetail.items.behaviorChange")}</h3>
        <ToldItem name="behavior_change" told={material?.behavior_change}>
          {(change) => (
            <DetailList
              items={[
                { name: t("screens.approvalDetail.items.before"), value: change.before },
                { name: t("screens.approvalDetail.items.after"), value: change.after },
              ]}
            />
          )}
        </ToldItem>
      </section>
      <section>
        <h3>{t("screens.approvalDetail.items.impact")}</h3>
        <ToldItem name="impact" told={material?.impact}>
          {(impact) => (
            <>
              <Lines lines={impact.changed} />
              <DetailList
                items={AREAS.map((area) => ({
                  name: t(`screens.approvalDetail.impact.${area}`),
                  value: (
                    <span data-impact={impact[area].result}>
                      <strong>{t(`screens.approvalDetail.impact.${impact[area].result}`)}</strong> {impact[area].detail}
                    </span>
                  ),
                }))}
              />
            </>
          )}
        </ToldItem>
      </section>
    </>
  );
}

function Related({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { pull_request: pr, material } = approval;
  const issues = approval.issues.map(issueOf);
  const pulls = material?.merge?.pulls ?? [];
  return (
    <section>
      <h3>{t("screens.approvalDetail.items.related")}</h3>
      <DetailList
        items={[
          ...(issues.length === 0
            ? []
            : [
                {
                  name: t("screens.approvalDetail.items.issues"),
                  value: issues.map((i) => (
                    <span key={i.ref}>
                      <External href={i.href}>{i.ref}</External>{" "}
                    </span>
                  )),
                },
              ]),
          ...(approval.gate === "release"
            ? []
            : [{ name: "Pull Request", value: pr === null ? t("screens.approvalDetail.items.noPullRequest") : <External href={pr.url}>{pr.url}</External> }]),
          ...(pulls.length === 0 ? [] : [{ name: t("screens.approvalDetail.items.pulls"), value: <Lines lines={pulls} /> }]),
        ]}
      />
    </section>
  );
}

// 設計の承認の Pull Request の版の文書を開く path。Pull Request の無い承認と、ほかの承認は null
function pullDocumentsPath({ gate, project_id, pull_request: pr }: Approval): string | null {
  const [, repo, number] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(pr?.url ?? "") ?? [];
  return gate !== "design" || repo === undefined ? null : documentsPath(project_id, { repo, ref: `pr:${number}` });
}

function Overview({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const documents = pullDocumentsPath(approval);
  const { material, gate } = approval;
  const merge = material?.merge ?? null;
  const target = [
    ...(merge === null || merge.into === null ? [] : [{ name: t("screens.approvalDetail.items.into"), value: merge.into }]),
    ...(merge === null || merge.head === null ? [] : [{ name: t("screens.approvalDetail.items.head"), value: <code>{merge.head}</code> }]),
    ...(merge === null || merge.reask === null ? [] : [{ name: t("screens.approvalDetail.items.reask"), value: merge.reask }]),
  ];
  return (
    <>
      <section className="nd-decide">
        <h3>{t("screens.approvalDetail.items.decide")}</h3>
        {gate === "issue_request" ? null : <p>{t(DECIDE_KEYS[gate])}</p>}
        {target.length === 0 ? null : <DetailList items={target} />}
        {documents === null ? null : (
          <p>
            <Link className="nd-inline" to={documents}>
              {t("screens.approvalDetail.items.readDocuments")}
            </Link>
          </p>
        )}
      </section>
      {material === null || material.summary === null ? null : (
        <section>
          <h3>{t("screens.approvalDetail.items.summary")}</h3>
          <DocumentBody markdown={material.summary} links="app-or-github" />
        </section>
      )}
      {gate === "release" ? <ReleaseReason material={material} /> : <ChangeReason material={material} />}
      <Unverified material={material} />
      <section>
        <h3>{t("screens.approvalDetail.items.rollback")}</h3>
        <ToldItem name="rollback" told={material?.rollback}>
          {(rollback) => (
            <>
              <p className="nd-plain">{rollback.steps}</p>
              <p>
                {t("screens.approvalDetail.items.rollbackMinutes", { minutes: String(rollback.minutes) })}{" "}
                {t(rollback.data_change ? "screens.approvalDetail.items.dataChanged" : "screens.approvalDetail.items.dataUnchanged")}
              </p>
            </>
          )}
        </ToldItem>
      </section>
      <Related approval={approval} />
    </>
  );
}

// ---- 差分・含まれる PR ----

function Diff({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { material, pull_request: pr } = approval;
  return (
    <>
      <ToldItem name="change_size" told={material?.change_size}>
        {(size) => <p>{t("screens.approvalDetail.items.changeSize", { files: String(size.files), additions: String(size.additions), deletions: String(size.deletions) })}</p>}
      </ToldItem>
      {material === null || material.diff === null ? null : (
        <section>
          <h3>{t("screens.approvalDetail.items.documentDiff")}</h3>
          <div className="nd-scroll nd-code" tabIndex={0}>
            <pre data-diff="">
              <DiffText text={material.diff} />
            </pre>
          </div>
        </section>
      )}
      {pr === null ? null : (
        <p>
          <External href={`${pr.url}/files`}>{t("screens.approvalDetail.items.codeDiff")}</External>
        </p>
      )}
    </>
  );
}

function IncludedPulls({ material }: { material: RunMaterial | null }) {
  return (
    <ToldItem name="included_pulls" told={material?.included_pulls}>
      {(pulls) => (
        <ul>
          {pulls.items.map((pull) => (
            <li key={pull.number}>
              #{pull.number} {pull.title}
            </li>
          ))}
        </ul>
      )}
    </ToldItem>
  );
}

// ---- 確認結果 ----

type Finding = NonNullable<RunMaterial["design_review"]>["findings"][number];

function Findings({ findings }: { findings: readonly Finding[] }) {
  return (
    <ul>
      {findings.map((f, index) => (
        <li key={index}>
          <strong>{f.severity}</strong> {f.aspect} <code>{f.line === null ? f.path : `${f.path}:${f.line}`}</code>
          <DocumentBody markdown={f.body} links="app-or-github" />
        </li>
      ))}
    </ul>
  );
}

// 設計のレビューの結果。省いたときは理由を出し、「問題なし」とは書かない
function DesignReview({ review }: { review: NonNullable<RunMaterial["design_review"]> }) {
  const { t } = useI18n();
  return (
    <section data-review="">
      <h3>{t("screens.approvalDetail.items.designReview")}</h3>
      {review.skipped !== null ? (
        <p>{t("screens.approvalDetail.items.reviewSkipped", { reason: review.skipped })}</p>
      ) : (
        <>
          <p>{t("screens.approvalDetail.items.reviewed", { rounds: review.rounds ?? 0, count: review.findings.length })}</p>
          <Findings findings={review.findings} />
        </>
      )}
    </section>
  );
}

function Checks({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { material, pull_request: pr } = approval;
  const deploys = material?.merge?.deploys_checked ?? [];
  return (
    <>
      <section>
        <h3>{t("screens.approvalDetail.items.criteria")}</h3>
        <ToldItem name="criteria" told={material?.criteria}>
          {(criteria) => (
            <ul className="nd-checks">
              {criteria.items.map((item, index) => (
                <li key={index}>
                  <StatusBadge tone={item.met ? "done" : "failed"} labelKey={item.met ? "screens.approvalDetail.items.met" : "screens.approvalDetail.items.unmet"} />
                  <span>
                    {item.criterion}
                    <br />
                    <span className="nd-note">{item.test}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </ToldItem>
      </section>
      <section>
        <h3>{t("screens.approvalDetail.items.ci")}</h3>
        <ToldItem name="ci" told={material?.ci}>
          {(ci) => (
            <>
              <p>
                {t(TOLD_CI_KEYS[ci.result])} {t("screens.approvalDetail.items.ciAt", { head: ci.head.slice(0, 8), passed: String(ci.passed) })}
              </p>
              {ci.failed.length === 0 ? null : <p>{t("screens.approvalDetail.items.ciFailed", { names: ci.failed.join(" ") })}</p>}
              {ci.running.length === 0 ? null : <p>{t("screens.approvalDetail.items.ciRunning", { names: ci.running.join(" ") })}</p>}
            </>
          )}
        </ToldItem>
        {pr === null ? null : pr.github === null ? (
          <p>{t("screens.approvalDetail.items.githubUnread")}</p>
        ) : (
          <p>
            {t("screens.approvalDetail.items.githubNow")} {t("screens.approvalDetail.items.diff", { files: pr.github.changed_files, lines: pr.github.changed_lines })} {t(CI_KEYS[pr.github.ci])}
          </p>
        )}
      </section>
      <section>
        <h3>{t("screens.approvalDetail.items.review")}</h3>
        <ToldItem name="review" told={material?.review}>
          {(review) => (
            <>
              <p>{t("screens.approvalDetail.items.codeReviewed", { rounds: String(review.rounds), fixes: String(review.fixes), count: String(review.findings.length) })}</p>
              <Findings findings={review.findings} />
            </>
          )}
        </ToldItem>
      </section>
      {material === null || material.design_review === null ? null : <DesignReview review={material.design_review} />}
      {deploys.length === 0 ? null : (
        <section>
          <h3>{t("screens.approvalDetail.items.deploysChecked")}</h3>
          <Lines lines={deploys} />
        </section>
      )}
    </>
  );
}

// ---- 全体 ----

type Tab = { id: string; label: string; body: ReactNode };

function Tabs({ tabs }: { tabs: readonly Tab[] }) {
  const { t } = useI18n();
  const [chosen, setChosen] = useState("overview");
  return (
    <>
      <div className="nd-modes nd-tabs" role="group" aria-label={t("screens.approvalDetail.tabs.label")}>
        {tabs.map((tab) => (
          <button key={tab.id} type="button" aria-pressed={tab.id === chosen} onClick={() => setChosen(tab.id)}>
            {tab.label}
          </button>
        ))}
      </div>
      <div data-tab={chosen}>{tabs.find((tab) => tab.id === chosen)?.body}</div>
    </>
  );
}

function RunApprovalMaterial({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { material, pull_request: pr, gate } = approval;
  const size = material?.change_size;
  const files = size?.state === "known" ? size.files : pr?.github?.changed_files;
  const included = material?.included_pulls;
  const counted = (label: string, count: number | undefined) => (count === undefined ? label : `${label} ${count}`);
  const overview = { id: "overview", label: t("screens.approvalDetail.tabs.overview"), body: <Overview approval={approval} /> };
  return (
    <>
      <Tabs
        tabs={
          gate === "release"
            ? [overview, { id: "pulls", label: counted(t("screens.approvalDetail.tabs.pulls"), included?.state === "known" ? included.items.length : undefined), body: <IncludedPulls material={material} /> }]
            : [
                overview,
                { id: "diff", label: counted(t("screens.approvalDetail.tabs.diff"), files), body: <Diff approval={approval} /> },
                { id: "checks", label: t("screens.approvalDetail.tabs.checks"), body: <Checks approval={approval} /> },
              ]
        }
      />
      {material === null || material.truncated.length === 0 ? null : (
        <p className="nd-note">{t("screens.approvalDetail.items.truncated", { names: material.truncated.join(" ") })}</p>
      )}
      {material === null || material.unknown_fields.length === 0 ? null : (
        <p className="nd-note">{t("screens.approvalDetail.items.unknownFields", { names: material.unknown_fields.join(" ") })}</p>
      )}
    </>
  );
}

/** 承認資料。末尾に要約値の先頭 8 文字を出す */
export function Material({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { issue_request: request } = approval;
  return (
    <section data-material="" aria-label={t("screens.approvalDetail.items.material")}>
      <h2>{approval.title}</h2>
      {approval.material?.ask !== undefined ? (
        <AskMaterial ask={approval.material.ask} />
      ) : request === null ? (
        <RunApprovalMaterial approval={approval} />
      ) : (
        <>
          <DetailList
            items={[
              { name: t("screens.approvalDetail.items.destination"), value: request.repository },
              { name: t("screens.approvalDetail.items.visibility"), value: request.visibility },
              { name: t("screens.approvalDetail.items.comparedVisibility"), value: request.compared_visibility },
              { name: t("screens.approvalDetail.items.issueTitle"), value: request.title },
              { name: t("screens.approvalDetail.items.labels"), value: request.labels.join(" ") },
            ]}
          />
          <h3>{t("screens.approvalDetail.items.issueBody")}</h3>
          <DocumentBody markdown={request.body} links="app-or-https" />
        </>
      )}
      <p className="nd-note">{t("screens.approvalDetail.items.digest", { digest: approval.material_digest.slice(0, 8) })}</p>
    </section>
  );
}

/** 承認カードの、変更の量・CI・未確認のことの件数。分からないものは、どう分からないかを書く */
export function ApprovalFacts({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const missing = useMissing();
  const { material, pull_request: pr, gate } = approval;
  const github = pr?.github ?? null;
  // 知らせた値の短い表示。知らせない NDF なら GitHub から読んだ値（fromPr）を使い、それも無ければどう分からないかを書く
  const short = <T extends Told>(told: T | undefined, known: (value: Known<T>) => string, fromPr: string | null = null): string =>
    told === undefined && fromPr !== null ? fromPr : (missing(told)?.short ?? known(told as Known<T>));
  const count = (value: { items: readonly unknown[] }): string => t("screens.approvalDetail.items.count", { count: value.items.length });
  const changed = short(
    material?.change_size,
    (size) => t("screens.approvalDetail.items.changeSize", { files: String(size.files), additions: String(size.additions), deletions: String(size.deletions) }),
    github === null ? null : t("screens.approvalDetail.items.diff", { files: github.changed_files, lines: github.changed_lines }),
  );
  const result = short(material?.ci, (ci) => t(TOLD_CI_KEYS[ci.result]), github === null ? null : t(CI_KEYS[github.ci]));
  return (
    <DetailList
      items={[
        ...(gate === "release"
          ? [{ name: t("screens.approvalDetail.tabs.pulls"), value: short(material?.included_pulls, count) }]
          : [
              { name: t("screens.approvalDetail.items.changes"), value: changed },
              { name: t("screens.approvalDetail.items.ci"), value: result },
            ]),
        { name: t("screens.approvalDetail.items.unverified"), value: short(material?.unverified, count) },
      ]}
    />
  );
}
