import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ReactNode, useMemo, useState } from "react";
import { generatePath, Link, useLocation } from "react-router";
import type { FrameState, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible } from "../ui/collapsible.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { DocumentBody } from "../ui/document-body.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { type Decision, DecisionStatus, projectNameOf, ReasonField, SprintLink, useDecision, Waiting } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { useNoticeRead } from "./shared/notice-read.ts";
import { useScreenRead } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R6 承認の詳細。承認資料を読み、承認するか差し戻すかを確定する。起票の依頼は送信先と中身を出し、起票するかを決める
// （web-screens.md の「承認の流れ」）

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "approvals.get" }>;
type Approval = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type Word = NonNullable<Approval["answer"]>["word"];

const ANSWER = "approvals.answer";

const GATE_KEYS: Record<Approval["gate"], MessageKey> = {
  design: "screens.approvals.kinds.design",
  merge: "screens.approvals.kinds.merge",
  other: "screens.approvals.kinds.other",
  issue_request: "screens.approvals.kinds.issueRequest",
};

const WORD_KEYS: Record<Word, MessageKey> = {
  approved: "screens.approvalDetail.words.approved",
  request_changes: "screens.approvalDetail.words.request_changes",
  drop: "screens.approvalDetail.words.drop",
  rejected: "screens.approvalDetail.words.rejected",
};

// 起票の依頼の 2 つの答えの語
const ISSUE_WORD_KEYS: Partial<Record<Word, MessageKey>> = {
  approved: "screens.approvalDetail.actions.createIssue",
  rejected: "screens.approvalDetail.actions.skipIssue",
};

const CI_KEYS: Record<NonNullable<NonNullable<Approval["pull_request"]>["github"]>["ci"], MessageKey> = {
  success: "screens.approvalDetail.ci.success",
  failure: "screens.approvalDetail.ci.failure",
  pending: "screens.approvalDetail.ci.pending",
  none: "screens.approvalDetail.ci.none",
};

const OUTCOME_KEYS = {
  destination_unregistered: "screens.approvalDetail.outcomes.destination_unregistered",
  visibility_widened: "screens.approvalDetail.outcomes.visibility_widened",
} as const;

const DELIVERY_KEYS: Record<NonNullable<Approval["delivery_reason"]>, MessageKey> = {
  answer_unavailable: "screens.approvalDetail.delivery.answer_unavailable",
  approval_changed: "screens.approvalDetail.delivery.approval_changed",
  launch_failed: "screens.approvalDetail.delivery.launch_failed",
};

// owner/name#N を、課題の番号と GitHub の行き先に分ける
const issueOf = (ref: string) => {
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

function Heading({ approval, frame, now }: { approval: Approval; frame: FrameState; now: number }) {
  const { t } = useI18n();
  const { project_id: projectId, sprint_id: sprintId, organizer_id: organizerId, pull_request: pr } = approval;
  const issues = approval.issues.map(issueOf);
  const repositories = [...new Set(issues.map((i) => i.repository))];
  const isRequest = approval.gate === "issue_request";
  const source =
    sprintId !== null ? (
      <SprintLink projectId={projectId} sprintId={sprintId} />
    ) : organizerId !== null ? (
      <Link to={generatePath(routePath("R15"), { projectId, organizerId })}>{t("screens.decision.items.openOrganizer")}</Link>
    ) : null;
  const items = [
    { name: t("screens.decision.items.project"), value: projectNameOf(frame, projectId) },
    ...(isRequest || repositories.length === 0 ? [] : [{ name: t("screens.approvalDetail.items.repository"), value: repositories.join(" ") }]),
    ...(isRequest || issues.length === 0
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
    ...(isRequest
      ? []
      : [{ name: "Pull Request", value: pr === null ? t("screens.approvalDetail.items.noPullRequest") : <External href={pr.url}>{pr.url}</External> }]),
    ...(approval.waiting_since === null
      ? []
      : [{ name: t("screens.decision.items.waitingSince"), value: <Waiting since={approval.waiting_since} now={now} /> }]),
    ...(source === null ? [] : [{ name: t("screens.decision.items.source"), value: source }]),
  ];
  return (
    <section>
      <p>
        <StatusBadge tone="waiting" labelKey={GATE_KEYS[approval.gate]} />
      </p>
      <DetailList items={items} />
    </section>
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

// 確定した答えが NDF へ渡らなかった理由。画面から渡せないときは、マシンの端末で打つコマンドも出す
function DeliveryFailed({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  if (approval.delivery !== "failed") return null;
  const number = issueOf(approval.issues[0] ?? "").number;
  return (
    <div data-delivery="failed">
      <p role="alert">{t(approval.delivery_reason ? DELIVERY_KEYS[approval.delivery_reason] : "screens.approvalDetail.delivery.failed")}</p>
      {approval.delivery_reason === "answer_unavailable" ? (
        <ul>
          <li>
            {t("screens.approvalDetail.words.approved")} <code>{`ndf run ${number} --approve`}</code>
          </li>
          <li>
            {t("screens.approvalDetail.words.request_changes")} <code>{`ndf run ${number} --reject "${t("fields.approvals_answer.reason.label")}"`}</code>
          </li>
        </ul>
      ) : null}
      {approval.delivery_text ? <p>{approval.delivery_text}</p> : null}
    </div>
  );
}

type LaneMaterial = NonNullable<Approval["material"]>;

// 設計のレビューの結果。省いたときは理由を出し、「問題なし」とは書かない
function DesignReview({ review }: { review: NonNullable<LaneMaterial["design_review"]> }) {
  const { t } = useI18n();
  return (
    <div data-review="">
      <h3>{t("screens.approvalDetail.items.designReview")}</h3>
      {review.skipped !== null ? (
        <p>{t("screens.approvalDetail.items.reviewSkipped", { reason: review.skipped })}</p>
      ) : (
        <>
          <p>{t("screens.approvalDetail.items.reviewed", { rounds: review.rounds ?? 0, count: review.findings.length })}</p>
          <ul>
            {review.findings.map((f, index) => (
              <li key={index}>
                <strong>{f.severity}</strong> {f.aspect} <code>{f.line === null ? f.path : `${f.path}:${f.line}`}</code>
                <DocumentBody markdown={f.body} links="app-or-github" />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

// 本番へのマージの材料。NDF が「何が無いか」を書いた欄も、そのまま出す
function MergeMaterial({ merge }: { merge: NonNullable<LaneMaterial["merge"]> }) {
  const { t } = useI18n();
  const items = [
    { name: t("screens.approvalDetail.items.pulls"), value: <Lines lines={merge.pulls} /> },
    ...(merge.head === null ? [] : [{ name: t("screens.approvalDetail.items.head"), value: <code>{merge.head}</code> }]),
    ...(merge.into === null ? [] : [{ name: t("screens.approvalDetail.items.into"), value: merge.into }]),
    { name: t("screens.approvalDetail.items.deploysChecked"), value: <Lines lines={merge.deploys_checked} /> },
    { name: t("screens.approvalDetail.items.risks"), value: <Lines lines={merge.risks} /> },
    ...(merge.reask === null ? [] : [{ name: t("screens.approvalDetail.items.reask"), value: merge.reask }]),
  ];
  return <DetailList items={items} />;
}

function LaneApprovalMaterial({ material }: { material: LaneMaterial }) {
  const { t } = useI18n();
  return (
    <>
      {material.summary === null ? null : (
        <>
          <h3>{t("screens.approvalDetail.items.summary")}</h3>
          <DocumentBody markdown={material.summary} links="app-or-github" />
        </>
      )}
      {material.design_review === null ? null : <DesignReview review={material.design_review} />}
      {material.merge === null ? null : <MergeMaterial merge={material.merge} />}
      {material.diff === null ? null : (
        <Collapsible heading={t("screens.approvalDetail.items.documentDiff")}>
          <div className="nd-scroll" tabIndex={0}>
            <pre data-diff="">{material.diff}</pre>
          </div>
        </Collapsible>
      )}
      {material.truncated.length === 0 ? null : (
        <p className="nd-note">{t("screens.approvalDetail.items.truncated", { names: material.truncated.join(" ") })}</p>
      )}
      {material.unknown_fields.length === 0 ? null : (
        <p className="nd-note">{t("screens.approvalDetail.items.unknownFields", { names: material.unknown_fields.join(" ") })}</p>
      )}
    </>
  );
}

// 承認資料。末尾に要約値の先頭 8 文字を出す
function Material({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { material, pull_request: pr, issue_request: request } = approval;
  return (
    <section data-material="" aria-label={t("screens.approvalDetail.items.material")}>
      <h2>{approval.title}</h2>
      {request === null ? (
        <>
          {material === null ? null : <LaneApprovalMaterial material={material} />}
          {pr === null ? null : pr.github === null ? (
            <p>{t("screens.approvalDetail.items.githubUnread")}</p>
          ) : (
            <p>
              {t("screens.approvalDetail.items.diff", { files: pr.github.changed_files, lines: pr.github.changed_lines })} {t(CI_KEYS[pr.github.ci])}
            </p>
          )}
        </>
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

function Answered({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { answer, issue_request: request } = approval;
  if (answer === null) return null;
  const wordKey = (request === null ? undefined : ISSUE_WORD_KEYS[answer.word]) ?? WORD_KEYS[answer.word];
  const outcome = request?.outcome;
  return (
    <section data-answered="">
      <DetailList
        items={[
          { name: t("screens.decision.items.answer"), value: t(wordKey) },
          { name: t("screens.decision.items.answeredBy"), value: answer.answered_by_name },
          { name: t("screens.decision.items.answeredAt"), value: <TimeText iso={answer.answered_at} mode="absolute" /> },
          ...(answer.reason === null ? [] : [{ name: t("fields.approvals_answer.reason.label"), value: answer.reason }]),
        ]}
      />
      {outcome !== undefined && outcome !== null && outcome.reason !== null ? <p role="status">{t(OUTCOME_KEYS[outcome.reason])}</p> : null}
    </section>
  );
}

// 答えの欄。承認は確認のダイアログなしの 1 手（決定 23）。差し戻しは理由の欄を開く手で確認を兼ねる。
// 起票の依頼は、起票しないときに添える任意の理由の欄を初めから出す
function Answers({ approval, decision }: { approval: Approval; decision: Decision }) {
  const { t } = useI18n();
  const [rejecting, setRejecting] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const isRequest = approval.gate === "issue_request";
  const check = { version: approval.version, material_digest: approval.material_digest };

  // 入力欄の形で検査してから確定する。sends は「新しく送る」の確認に出す内容で、理由を添えられる答えなら、空のときも「なし」と出す
  const send = (answer: Word): void => {
    const takesReason = answer === "request_changes" || answer === "rejected";
    const values = { answer, ...(takesReason && (reason !== "" || answer === "request_changes") ? { reason } : {}) };
    const invalid = fieldErrorsOf(checkFields(ANSWER, values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    decision.submit(values, check, [
      { name: t("screens.decision.items.answer"), value: t((isRequest ? ISSUE_WORD_KEYS[answer] : undefined) ?? WORD_KEYS[answer]) },
      ...(takesReason ? [{ name: t("fields.approvals_answer.reason.label"), value: reason || t("screens.decision.items.none") }] : []),
    ]);
  };

  const reasonField = (
    <ReasonField id="nd-approval-reason" label={t("fields.approvals_answer.reason.label")} value={reason} onChange={setReason} errorKey={errors["reason"]} />
  );
  if (isRequest) {
    return (
      <div className="nd-answers" data-answers="">
        {reasonField}
        <div className="nd-answer-bar">
          <Button variant="approve" disabled={decision.locked} onClick={() => send("approved")}>
            {t("screens.approvalDetail.actions.createIssue")}
          </Button>
          <Button disabled={decision.locked} onClick={() => send("rejected")}>
            {t("screens.approvalDetail.actions.skipIssue")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="nd-answers" data-answers="">
      {rejecting ? (
        <>
          {approval.gate === "merge" ? <p className="nd-note">{t("screens.approvalDetail.effects.mergeRequestChanges")}</p> : null}
          {reasonField}
          <p>
            <Button variant="primary" disabled={decision.locked} onClick={() => send("request_changes")}>
              {t("screens.approvalDetail.actions.confirmRequestChanges")}
            </Button>
          </p>
        </>
      ) : null}
      <div className="nd-answer-bar">
        <Button variant="approve" disabled={decision.locked} onClick={() => send("approved")}>
          {t("screens.approvalDetail.words.approved")}
        </Button>
        <Button disabled={decision.locked} onClick={() => setRejecting(true)}>
          {t("screens.approvalDetail.words.request_changes")}
        </Button>
        <Button disabled={decision.locked} onClick={() => setDropping(true)}>
          {t("screens.approvalDetail.words.drop")}
        </Button>
      </div>
      <ConfirmDialog
        open={dropping}
        title={t("screens.approvalDetail.words.drop")}
        body={t("screens.approvalDetail.effects.drop")}
        confirmLabel={t("screens.approvalDetail.words.drop")}
        onConfirm={() => {
          setDropping(false);
          send("drop");
        }}
        onClose={() => setDropping(false)}
      />
    </div>
  );
}

export function ApprovalDetailScreen({ client, io, frame, params }: RouteScreenProps<"R6">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  useNoticeRead(client, io);
  const approvalId = params["approvalId"] ?? "";
  const projectId = params["projectId"] ?? "";
  const spec = useMemo(
    () => ({
      reads: [{ op: "approvals.get" as const, item: { approval_id: approvalId } }] as const,
      snapshot: { kind: "approval" as const, targetId: approvalId },
      projectId,
      offline: "readable" as const,
      returnTo,
      select: (parts: Readonly<Record<string, unknown>>) => (parts["approvals.get"] ?? null) as Approval | null,
    }),
    [approvalId, projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const ids = useMemo(() => ({ approval_id: approvalId }), [approvalId]);
  const decision = useDecision({ client, io, op: ANSWER, ids, targetId: approvalId, projectId, returnTo, reload: read.reload });
  const approval = read.kind === "rows" || read.kind === "offline" ? read.value : null;

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (approval === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    body = (
      <div data-state="rows">
        <Heading approval={approval} frame={frame} now={io.clock.epochMs()} />
        <Material approval={approval} />
        <Answered approval={approval} />
        <DeliveryFailed approval={approval} />
        <DecisionStatus decision={decision} state={approval.state} delivery={approval.delivery} online={io.online()} />
        {/* 資料が変わったら、開いていた理由の欄を持ち越さない */}
        {approval.state !== "waiting" || decision.pending !== null ? null : approval.can_answer ? (
          <Answers key={approval.material_digest} approval={approval} decision={decision} />
        ) : (
          <p className="nd-note" role="status" data-owner-only="">
            {t("screens.approvalDetail.items.ownerOnly")}
          </p>
        )}
      </div>
    );
  }
  return (
    <>
      <TopBar title={t("routes.approvalDetail.title")} />
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {body}
    </>
  );
}
