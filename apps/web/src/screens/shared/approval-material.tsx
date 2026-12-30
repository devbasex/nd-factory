import type { ResultOf } from "@nd-factory/contracts/operation";
import type { ApprovalCategory } from "@nd-factory/contracts/rows/decisions";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { createContext, type ReactNode, useContext, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { documentsPath } from "../../routes/route-table.ts";
import { DetailList } from "../../ui/detail-list.tsx";
import { DocumentBody, isHiddenUrl } from "../../ui/document-body.tsx";
import { GithubRef, type RefRepo, RefRepoContext } from "../../ui/github-ref.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { UrlText } from "../../ui/url-text.tsx";
import { AskMaterial } from "./ask-material.tsx";
import { RequirementMaterial } from "./requirement-material.tsx";
import { TruncatedNote } from "./truncated-note.tsx";
import { VerifyMaterial } from "./verify-material.tsx";
import { DiffText } from "./diff-text.tsx";
import { diffFileTargets, type RunPlace } from "../local/editor-open.tsx";
import { groupRisks } from "./risk-groups.ts";

// 承認資料の中身（docs/nd-factory/detail/decisions.md の「承認資料」）。承認の詳細（R6）と、会話の横のパネル（R17）が同じものを出す。
// 決めること・推す回答・要点・選ぶとどうなるか・読む資料（Pull Request・文書・Issue）は、先に出す 5 つの並び（decision-outline.tsx、#1488）が持つので、ここでは繰り返さない。
// 並びは、マージ先と先頭のコミットの 1 行・判断に要る項目・変わる動作・影響する範囲・未確認のこと・元に戻す方法。差分と確認結果は別の見出しに分ける

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "approvals.get" }>;
export type Approval = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type RunMaterial = NonNullable<Approval["material"]>;

export const GATE_KEYS: Record<Approval["gate"], MessageKey> = {
  requirement: "screens.approvals.kinds.requirement",
  design: "screens.approvals.kinds.design",
  merge: "screens.approvals.kinds.merge",
  other: "screens.approvals.kinds.other",
  issue_request: "screens.approvals.kinds.issueRequest",
  release: "screens.approvals.kinds.release",
  release_pull: "screens.approvals.kinds.releasePull",
  ask: "screens.approvals.kinds.ask",
  verify: "screens.approvals.kinds.verify",
};

// 承認の区分の名前（docs/nd-factory/detail/decisions.md の「承認の区分」）
export const CATEGORY_KEYS: Record<ApprovalCategory, MessageKey> = {
  requirement: "screens.approvals.categories.requirement",
  design: "screens.approvals.categories.design",
  release: "screens.approvals.categories.release",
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

// owner/name#N を、リポジトリと課題の番号に分ける
export const issueOf = (ref: string) => {
  const [repository = "", number = ""] = ref.split("#");
  return { repository, number: Number(number) };
};

const isRelease = (gate: Approval["gate"]): boolean => gate === "release" || gate === "release_pull";

function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="nd-inline" href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function Lines({ lines }: { lines: readonly string[] }) {
  return (
    <ul>
      {lines.map((line, index) => (
        <li key={index}>
          <UrlText text={line} />
        </li>
      ))}
    </ul>
  );
}

// ---- Pull Request のタイトル ----

const PULL_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/;

/** Pull Request の URL を、番号とタイトルのリンクにする。タイトルは API が GitHub から読んだ、依頼と同じリポジトリのものだけ。読めなければ URL のまま */
function PullLink({ approval, url }: { approval: Approval; url: string }) {
  const [, repository, number] = PULL_URL.exec(url) ?? [];
  const title = repository?.toLowerCase() === repositoryOf(approval)?.toLowerCase() ? approval.pull_titles.find((p) => String(p.number) === number)?.title : undefined;
  return <External href={url}>{title === undefined ? url : `#${number} ${title}`}</External>;
}

// 含む Pull Request の並び。NDF が「見つからなかった」と書いた行と、伏せた印の入った URL は、ほかの文と同じに出す
function PullLines({ approval, lines }: { approval: Approval; lines: readonly string[] }) {
  return (
    <ul>
      {lines.map((line, index) => (
        <li key={index}>{PULL_URL.test(line) && !isHiddenUrl(line) ? <PullLink approval={approval} url={line} /> : <UrlText text={line} />}</li>
      ))}
    </ul>
  );
}

// 同じ文の危険は 1 行と件数にまとめ、開けばすべての行を読める
function Risks({ lines }: { lines: readonly string[] }) {
  const { t } = useI18n();
  return (
    <ul>
      {groupRisks(lines).map((group) => (
        <li key={group.text} data-risk-count={group.lines.length}>
          {group.lines.length === 1 ? (
            <UrlText text={group.lines[0] ?? ""} />
          ) : (
            <details>
              {/* 押すと開く見出しなので、文の中の URL はリンクにしない。開いた行がリンクを持つ */}
              <summary>{t("screens.approvalDetail.items.sameRisks", { text: group.text, count: String(group.lines.length) })}</summary>
              <Lines lines={group.lines} />
            </details>
          )}
        </li>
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
function useMissing(): (told: Told | undefined) => { kind: "unsupported" | "none" | "unavailable"; text: string } | null {
  const { t } = useI18n();
  return (told) => {
    if (told === undefined) return { kind: "unsupported", text: t("screens.approvalDetail.told.unsupported") };
    if (told.state === "none") return { kind: "none", text: t("screens.approvalDetail.told.none", { detail: told.detail }) };
    if (told.state === "unavailable") return { kind: "unavailable", text: t("screens.approvalDetail.told.unavailable", { reason: told.reason }) };
    return null;
  };
}

// 知らせの無い項目を、省くか。要求の承認は作る前の依頼で、変わる動作や確認結果を持たないのが普通なので、「対応していません」を並べない（#2559）
const OnlyToldContext = createContext(false);

type Known<T> = Extract<NonNullable<T>, { state: "known" }>;

function ToldItem<T extends Told>({ name, told, children }: { name: string; told: T | undefined; children: (known: Known<T>) => ReactNode }) {
  const missing = useMissing()(told);
  if (useContext(OnlyToldContext) && told === undefined) return null;
  return (
    <div data-item={name} data-told={missing?.kind ?? "known"}>
      {missing === null ? children(told as Known<T>) : (
        <p className="nd-note">
          <UrlText text={missing.text} />
        </p>
      )}
    </div>
  );
}

/** 1 つの項目だけの節 */
function ToldSection<T extends Told>({ title, ...item }: { title: string; name: string; told: T | undefined; children: (known: Known<T>) => ReactNode }) {
  if (useContext(OnlyToldContext) && item.told === undefined) return null;
  return (
    <section>
      <h3>{title}</h3>
      <ToldItem {...item} />
    </section>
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
  if (useContext(OnlyToldContext) && told === undefined && risks.length === 0) return null;
  return (
    <section>
      <h3>{t("screens.approvalDetail.items.unverified")}</h3>
      {/* 未検証のリスクだけを知らせる承認（リリースの PR）では、知らせが無いとは出さない */}
      {told === undefined && risks.length > 0 ? null : (
        <ToldItem name="unverified" told={told}>
          {() => null}
        </ToldItem>
      )}
      {found.length === 0 ? null : (
        <ul>
          {found.map((item, index) => (
            <li key={index}>
              <UrlText text={item.what} />
              <br />
              <span className="nd-note">
                <UrlText text={t("screens.approvalDetail.items.unverifiedImpact", { impact: item.impact })} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {risks.length === 0 ? null : (
        <>
          <h4>{t("screens.approvalDetail.items.risks")}</h4>
          <Risks lines={risks} />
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
                { name: t("screens.approvalDetail.items.compatibility"), value: <UrlText text={impact.compatibility} /> },
              ]}
            />
          )}
        </ToldItem>
      </section>
      <section>
        <h3>{t("screens.approvalDetail.items.levelReason")}</h3>
        <ToldItem name="level_reason" told={material?.level_reason}>
          {(reason) => (
            <p>
              <UrlText text={reason.text} />
            </p>
          )}
        </ToldItem>
      </section>
    </>
  );
}

function ChangeReason({ material }: { material: RunMaterial | null }) {
  const { t } = useI18n();
  return (
    <>
      <ToldSection title={t("screens.approvalDetail.items.behaviorChange")} name="behavior_change" told={material?.behavior_change}>
        {(change) => (
          <DetailList
            items={[
              { name: t("screens.approvalDetail.items.before"), value: <UrlText text={change.before} /> },
              { name: t("screens.approvalDetail.items.after"), value: <UrlText text={change.after} /> },
            ]}
          />
        )}
      </ToldSection>
      <ToldSection title={t("screens.approvalDetail.items.impact")} name="impact" told={material?.impact}>
        {(impact) => (
          <>
            <Lines lines={impact.changed} />
            <DetailList
              items={AREAS.map((area) => ({
                name: t(`screens.approvalDetail.impact.${area}`),
                value: (
                  <span data-impact={impact[area].result}>
                    <strong>{t(`screens.approvalDetail.impact.${impact[area].result}`)}</strong> <UrlText text={impact[area].detail} />
                  </span>
                ),
              }))}
            />
          </>
        )}
      </ToldSection>
    </>
  );
}

/** 関連する資料。5 つの並びの読む資料に無い、含む Pull Request だけを出す（リリースの承認は「含まれる Pull Request」のタブに出す） */
function Related({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const pulls = approval.material?.merge?.pulls ?? [];
  if (pulls.length === 0 || isRelease(approval.gate)) return null;
  return (
    <section>
      <h3>{t("screens.approvalDetail.items.pulls")}</h3>
      <PullLines approval={approval} lines={pulls} />
    </section>
  );
}

// 設計の承認の Pull Request の版の文書を開く path。path を渡せば、その文書を開く。Pull Request の無い承認と、ほかの承認は null
export function pullDocumentsPath({ gate, project_id, pull_request: pr }: Approval, path?: string): string | null {
  const [, repo, number] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(pr?.url ?? "") ?? [];
  return gate !== "design" || repo === undefined ? null : documentsPath(project_id, { repo, ref: `pr:${number}`, ...(path === undefined ? {} : { path }) });
}

// マージ先の文（NDF の文）から、ブランチの名前だけを取る。マージしない承認（PR を作らないリリース）の文からは取れず、null
const branchOf = (into: string): string | null => /([\w./-]+)\s*へ/u.exec(into)?.[1] ?? null;

// 承認のリポジトリ（owner/name）。Pull Request の URL、最初の課題、承認の置き場の順に取る
function repositoryOf({ pull_request: pr, issues, place }: Approval): string | null {
  const [, repo] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(pr?.url ?? "") ?? [];
  return repo ?? (issues[0] === undefined ? null : issueOf(issues[0]).repository || null) ?? place?.repository ?? null;
}

/** 承認の文の中の番号が指すリポジトリと管理先。管理先の届かない承認（前の nd ランタイムのもの）は GitHub とみなす */
export const refRepoOf = (approval: Approval): RefRepo => ({ repo: repositoryOf(approval), redmine: approval.tracker ?? null });

// マージ先と先頭のコミットを 1 行に出す。SHA は 7 字に縮め、全体は title で読める
function MergeLine({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const merge = approval.material?.merge ?? null;
  if (merge === null || (merge.into === null && merge.head === null)) return null;
  const repository = repositoryOf(approval);
  const branch = merge.into === null ? null : branchOf(merge.into);
  const head =
    merge.head === null ? null : repository === null ? (
      <code title={merge.head}>{merge.head.slice(0, 7)}</code>
    ) : (
      <a className="nd-inline" href={`https://github.com/${repository}/commit/${merge.head}`} target="_blank" rel="noopener noreferrer" title={merge.head}>
        <code>{merge.head.slice(0, 7)}</code>
      </a>
    );
  return (
    <p data-part="merge-line">
      {branch === null ? <UrlText text={merge.into ?? ""} /> : t("screens.approvalDetail.items.intoBranch", { branch })}
      {merge.into === null || head === null ? null : " · "}
      {head}
    </p>
  );
}

function Overview({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { material, gate } = approval;
  const merge = material?.merge ?? null;
  // 中身を持つ項目だけを出す。無ければ出さない
  const target = [
    ...(material?.version === undefined ? [] : [{ name: t("screens.approvalDetail.items.version"), value: material.version }]),
    ...(material?.unreleased === undefined ? [] : [{ name: t("screens.approvalDetail.items.unreleased"), value: <UrlText text={material.unreleased} /> }]),
    ...(merge === null || merge.reask === null ? [] : [{ name: t("screens.approvalDetail.items.reask"), value: <UrlText text={merge.reask} /> }]),
    ...(material?.on_github === undefined ? [] : [{ name: t("screens.approvalDetail.items.onGithub"), value: <UrlText text={material.on_github} /> }]),
  ];
  return (
    <>
      {gate === "requirement" && material !== null ? <RequirementMaterial material={material} /> : null}
      {/* 設計の承認の目的・変えないこと・決めることは、先に出す要点が持つ */}
      {gate === "design" && material !== null ? <RequirementMaterial material={{ ...material, purpose: undefined, unchanged: undefined, decisions: undefined }} /> : null}
      <MergeLine approval={approval} />
      {target.length === 0 ? null : (
        <section className="nd-decide">
          <DetailList items={target} />
        </section>
      )}
      {material?.confirmations === undefined ? null : (
        <section data-part="confirmations">
          <h3>{t("screens.approvalDetail.items.confirmations")}</h3>
          <p>
            <UrlText text={material.confirmations} />
          </p>
        </section>
      )}
      {material === null || material.summary === null ? null : (
        <section>
          <h3>{t("screens.approvalDetail.items.summary")}</h3>
          <DocumentBody markdown={material.summary} links="app-or-web-confirm" />
        </section>
      )}
      {isRelease(gate) ? <ReleaseReason material={material} /> : <ChangeReason material={material} />}
      <Unverified material={material} />
      {isRelease(gate) ? <DeploysChecked material={material} /> : null}
      <ToldSection title={t("screens.approvalDetail.items.rollback")} name="rollback" told={material?.rollback}>
        {(rollback) => (
          <>
            <p className="nd-plain">
              <UrlText text={rollback.steps} />
            </p>
            <p>
              {t("screens.approvalDetail.items.rollbackMinutes", { minutes: String(rollback.minutes) })}{" "}
              {t(rollback.data_change ? "screens.approvalDetail.items.dataChanged" : "screens.approvalDetail.items.dataUnchanged")}
            </p>
          </>
        )}
      </ToldSection>
      <Related approval={approval} />
    </>
  );
}

// ---- 差分・含まれる PR ----

/**
 * 承認の実行のリポジトリと Issue の番号。番号は、Issue を 1 つだけ指し、それが承認のリポジトリのものであるときだけ持ち、
 * 差分の実行の作業場所（`.worktrees/run/<番号>/`）を探すのに使う
 */
function runPlaceOf(approval: Approval): RunPlace {
  const repo = repositoryOf(approval);
  const [only, ...rest] = approval.issues.map(issueOf);
  const isRun = only !== undefined && rest.length === 0 && only.repository === repo;
  return { issue: isRun ? Number(only.number) : null, ...(repo === null ? {} : { repo }) };
}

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
              <DiffText text={material.diff} files={diffFileTargets(material.diff, runPlaceOf(approval))} />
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

/** 含む PR。番号と題の全体を、その PR へのリンクにする（#1148・#1153） */
function IncludedPulls({ approval }: { approval: Approval }) {
  const { repo } = useContext(RefRepoContext);
  const { material } = approval;
  const pulls = material?.merge?.pulls ?? [];
  // リリースの PR の承認は、含まれる PR を URL の並びで知らせる
  if (material?.included_pulls === undefined && pulls.length > 0) return <PullLines approval={approval} lines={pulls} />;
  return (
    <ToldItem name="included_pulls" told={material?.included_pulls}>
      {(pulls) => (
        <ul>
          {pulls.items.map((pull) => (
            <li key={pull.number}>
              <GithubRef repo={repo} number={pull.number}>
                #{pull.number} {pull.title}
              </GithubRef>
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
          <DocumentBody markdown={f.body} links="app-or-web-confirm" />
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
        <p>
          <UrlText text={t("screens.approvalDetail.items.reviewSkipped", { reason: review.skipped })} />
        </p>
      ) : (
        <>
          <p>{t("screens.approvalDetail.items.reviewed", { rounds: review.rounds ?? 0, count: review.findings.length })}</p>
          <Findings findings={review.findings} />
        </>
      )}
    </section>
  );
}

function DeploysChecked({ material }: { material: RunMaterial | null }) {
  const { t } = useI18n();
  const deploys = material?.merge?.deploys_checked ?? [];
  return deploys.length === 0 ? null : (
    <section>
      <h3>{t("screens.approvalDetail.items.deploysChecked")}</h3>
      <Lines lines={deploys} />
    </section>
  );
}

function Checks({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const only = useContext(OnlyToldContext);
  const { material, pull_request: pr } = approval;
  return (
    <>
      <ToldSection title={t("screens.approvalDetail.items.criteria")} name="criteria" told={material?.criteria}>
        {(criteria) => (
          <ul className="nd-checks">
            {criteria.items.map((item, index) => (
              <li key={index}>
                <StatusBadge tone={item.met ? "done" : "failed"} labelKey={item.met ? "screens.approvalDetail.items.met" : "screens.approvalDetail.items.unmet"} />
                <span>
                  <UrlText text={item.criterion} />
                  <br />
                  <span className="nd-note">
                    <UrlText text={item.test} />
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </ToldSection>
      {only && material?.ci === undefined && pr === null ? null : (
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
      )}
      <ToldSection title={t("screens.approvalDetail.items.review")} name="review" told={material?.review}>
        {(review) => (
          <>
            <p>{t("screens.approvalDetail.items.codeReviewed", { rounds: String(review.rounds), fixes: String(review.fixes), count: String(review.findings.length) })}</p>
            <Findings findings={review.findings} />
          </>
        )}
      </ToldSection>
      {material === null || material.design_review === null ? null : <DesignReview review={material.design_review} />}
      <DeploysChecked material={material} />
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
      {tabs.length === 1 ? null : (
        <div className="nd-modes nd-tabs" role="group" aria-label={t("screens.approvalDetail.tabs.label")}>
          {tabs.map((tab) => (
            <button key={tab.id} type="button" aria-pressed={tab.id === chosen} onClick={() => setChosen(tab.id)}>
              {tab.label}
            </button>
          ))}
        </div>
      )}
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
  // NDF が「見つからなかった」と書いた行は数えない
  const pulls = material?.merge?.pulls.filter((line) => /^https:/.test(line)).length;
  const counted = (label: string, count: number | undefined) => (count === undefined ? label : `${label} ${count}`);
  // 作る前の依頼（要求の承認）は、中身のある見出しだけを並べる
  const only = gate === "requirement";
  const hasDiff = pr !== null || size !== undefined || (material?.diff ?? null) !== null;
  const hasChecks = pr !== null || [material?.criteria, material?.ci, material?.review].some((told) => told !== undefined) || (material?.design_review ?? null) !== null;
  const overview = { id: "overview", label: t("screens.approvalDetail.tabs.overview"), body: <Overview approval={approval} /> };
  return (
    <OnlyToldContext value={only}>
      <Tabs
        tabs={
          isRelease(gate)
            ? [overview, { id: "pulls", label: counted(t("screens.approvalDetail.tabs.pulls"), included?.state === "known" ? included.items.length : pulls), body: <IncludedPulls approval={approval} /> }]
            : [
                overview,
                ...(only && !hasDiff ? [] : [{ id: "diff", label: counted(t("screens.approvalDetail.tabs.diff"), files), body: <Diff approval={approval} /> }]),
                ...(only && !hasChecks ? [] : [{ id: "checks", label: t("screens.approvalDetail.tabs.checks"), body: <Checks approval={approval} /> }]),
              ]
        }
      />
      <TruncatedNote material={material} />
      {material === null || material.unknown_fields.length === 0 ? null : (
        <p className="nd-note">{t("screens.approvalDetail.items.unknownFields", { names: material.unknown_fields.join(" ") })}</p>
      )}
    </OnlyToldContext>
  );
}

/** 承認資料。ハッシュ値は人が読む所に出さない（#1488） */
export function Material({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { issue_request: request } = approval;
  // 取り次ぎの資料があれば、5 つの並びはそれから組むので、元の資料の要点（なぜ聞いているか・分かったこと）は折り畳みの中に残す
  const relayed = approval.relay !== null;
  return (
    <section data-material="" aria-label={t("screens.approvalDetail.items.material")}>
      {/* 文の `#番号` と含む PR が指すリポジトリ。PR も課題も無い承認（リリースの確認など）は、承認の置き場のリポジトリになる */}
      <RefRepoContext value={refRepoOf(approval)}>
      {approval.material?.verify !== undefined ? (
        <>
          <VerifyMaterial approvalId={approval.approval_id} verify={approval.material.verify} relayed={relayed} />
          <TruncatedNote material={approval.material} />
        </>
      ) : approval.material?.ask !== undefined ? (
        <>
          <AskMaterial ask={approval.material.ask} repo={runPlaceOf(approval).repo} relayed={relayed} />
          <TruncatedNote material={approval.material} />
        </>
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
      </RefRepoContext>
    </section>
  );
}
