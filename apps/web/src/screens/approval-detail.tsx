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
import { useScreenRead } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R6 承認の詳細。承認資料を読み、承認するか差し戻すかを確定する。起票の依頼は送信先と中身を出し、起票するかを決める
// （web-screens.md の「承認の流れ」）

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "approvals.get" }>;
type Approval = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type Word = Approval["routes"][number];
type OtherWord = Exclude<Word, "approved" | "request_changes">;

const ANSWER = "approvals.answer";

const GATE_KEYS: Record<Approval["gate"], MessageKey> = {
  design: "screens.approvals.kinds.design",
  release: "screens.approvals.kinds.release",
  redline: "screens.approvals.kinds.redline",
  issue_request: "screens.approvals.kinds.issueRequest",
};

const WORD_KEYS: Record<Word, MessageKey> = {
  approved: "screens.approvalDetail.words.approved",
  request_changes: "screens.approvalDetail.words.request_changes",
  rejected: "screens.approvalDetail.words.rejected",
  retry: "screens.approvalDetail.words.retry",
  finish: "screens.approvalDetail.words.finish",
  cancel: "screens.approvalDetail.words.cancel",
};

// 起票の依頼の 2 つの答えの語
const ISSUE_WORD_KEYS: Partial<Record<Word, MessageKey>> = {
  approved: "screens.approvalDetail.actions.createIssue",
  rejected: "screens.approvalDetail.actions.skipIssue",
};

// 「ほかの答え」の確認のダイアログに出す、レーンが止まるかどうか（decisions.md の「答えの送達」）
const OTHER_EFFECTS: Record<OtherWord, MessageKey> = {
  rejected: "screens.approvalDetail.effects.rejected",
  retry: "screens.approvalDetail.effects.retry",
  finish: "screens.approvalDetail.effects.finish",
  cancel: "screens.approvalDetail.effects.cancel",
};
const OTHER_WORDS = Object.keys(OTHER_EFFECTS) as OtherWord[];

const CI_KEYS: Record<NonNullable<Approval["pull_request"]>["ci"], MessageKey> = {
  success: "screens.approvalDetail.ci.success",
  failure: "screens.approvalDetail.ci.failure",
  pending: "screens.approvalDetail.ci.pending",
  none: "screens.approvalDetail.ci.none",
};

const OUTCOME_KEYS = {
  destination_unregistered: "screens.approvalDetail.outcomes.destination_unregistered",
  visibility_widened: "screens.approvalDetail.outcomes.visibility_widened",
} as const;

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
    ...(isRequest || pr === null ? [] : [{ name: "Pull Request", value: <External href={pr.url}>{pr.url}</External> }]),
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

// 承認資料。末尾に要約値の先頭 8 文字を出す
function Material({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { material, pull_request: pr, issue_request: request } = approval;
  return (
    <section data-material="" aria-label={t("screens.approvalDetail.items.material")}>
      <h2>{approval.title}</h2>
      {request === null ? (
        <>
          {material === null ? null : <DocumentBody markdown={material} links="app-or-https" />}
          {pr === null ? null : (
            <p>
              {t("screens.approvalDetail.items.diff", { files: pr.changed_files, lines: pr.changed_lines })} {t(CI_KEYS[pr.ci])}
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
          ...(answer.drop_issues.length === 0
            ? []
            : [{ name: t("fields.approvals_answer.drop_issues.label"), value: answer.drop_issues.map((n) => `#${n}`).join(" ") }]),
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
  const [asking, setAsking] = useState<OtherWord | null>(null);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [drop, setDrop] = useState<readonly number[]>([]);
  const check = { version: approval.version, material_digest: approval.material_digest };

  // 「新しく送る」の確認に出す内容。send が組んだ値から作る。この答えに添えられる項目（takes）が空なら「なし」にする
  const sendsOf = (values: { answer: Word; reason?: string; drop_issues?: number[] }, takes: { reason: boolean; drop: boolean }) => {
    const none = t("screens.decision.items.none");
    const { answer, reason: sentReason, drop_issues: dropped } = values;
    const wordKey = (approval.gate === "issue_request" ? ISSUE_WORD_KEYS[answer] : undefined) ?? WORD_KEYS[answer];
    return [
      { name: t("screens.decision.items.answer"), value: t(wordKey) },
      ...(takes.reason ? [{ name: t("fields.approvals_answer.reason.label"), value: sentReason || none }] : []),
      ...(takes.drop
        ? [{ name: t("fields.approvals_answer.drop_issues.label"), value: dropped?.map((n) => `#${n}`).join(" ") ?? none }]
        : []),
    ];
  };

  // 入力欄の形で検査してから確定する。外す課題は設計承認ゲートの依頼にだけ添える
  const send = (answer: Word, text: string): boolean => {
    const takes = { reason: answer !== "approved", drop: approval.gate === "design" };
    const values = {
      answer,
      ...(takes.reason && (text !== "" || answer === "request_changes") ? { reason: text } : {}),
      ...(takes.drop && drop.length > 0 ? { drop_issues: [...drop].sort((a, b) => a - b) } : {}),
    };
    const invalid = fieldErrorsOf(checkFields(ANSWER, values));
    if (invalid !== null) {
      setErrors(invalid);
      return false;
    }
    setErrors({});
    decision.submit(values, check, sendsOf(values, takes));
    return true;
  };

  if (approval.gate === "issue_request") {
    return (
      <div className="nd-answers" data-answers="">
        <ReasonField
          id="nd-approval-reason"
          label={t("fields.approvals_answer.reason.label")}
          value={reason}
          onChange={setReason}
          errorKey={errors["reason"]}
        />
        <div className="nd-answer-bar">
          <Button variant="approve" disabled={decision.locked} onClick={() => send("approved", "")}>
            {t("screens.approvalDetail.actions.createIssue")}
          </Button>
          <Button disabled={decision.locked} onClick={() => send("rejected", reason)}>
            {t("screens.approvalDetail.actions.skipIssue")}
          </Button>
        </div>
      </div>
    );
  }

  const others = OTHER_WORDS.filter((word) => approval.routes.includes(word));
  const candidates = approval.gate === "design" ? approval.issues.map(issueOf) : [];
  return (
    <div className="nd-answers" data-answers="">
      {candidates.length === 0 ? null : (
        <fieldset className="nd-choices">
          <legend>{t("fields.approvals_answer.drop_issues.label")}</legend>
          {candidates.map((issue) => (
            <label key={issue.ref} className="nd-choice">
              <input
                type="checkbox"
                value={issue.number}
                checked={drop.includes(issue.number)}
                onChange={(event) =>
                  setDrop((list) => (event.target.checked ? [...list, issue.number] : list.filter((n) => n !== issue.number)))
                }
              />
              <span>{issue.ref}</span>
            </label>
          ))}
        </fieldset>
      )}
      {rejecting ? (
        <>
          <ReasonField
            id="nd-approval-reason"
            label={t("fields.approvals_answer.reason.label")}
            value={reason}
            onChange={setReason}
            errorKey={asking === null ? errors["reason"] : undefined}
          />
          <p>
            <Button variant="primary" disabled={decision.locked} onClick={() => send("request_changes", reason)}>
              {t("screens.approvalDetail.actions.confirmRequestChanges")}
            </Button>
          </p>
        </>
      ) : null}
      <div className="nd-answer-bar">
        <Button variant="approve" disabled={decision.locked} onClick={() => send("approved", "")}>
          {t("screens.approvalDetail.words.approved")}
        </Button>
        <Button disabled={decision.locked} onClick={() => setRejecting(true)}>
          {t("screens.approvalDetail.words.request_changes")}
        </Button>
      </div>
      {others.length === 0 ? null : (
        <Collapsible heading={t("screens.approvalDetail.actions.others")}>
          {others.map((word) => (
            <Button
              key={word}
              disabled={decision.locked}
              onClick={() => {
                setErrors({});
                setReason("");
                setRejecting(false);
                setAsking(word);
              }}
            >
              {t(WORD_KEYS[word])}
            </Button>
          ))}
        </Collapsible>
      )}
      {asking === null ? null : (
        <ConfirmDialog
          open
          title={t(WORD_KEYS[asking])}
          body={t(OTHER_EFFECTS[asking])}
          confirmLabel={t(WORD_KEYS[asking])}
          onConfirm={() => {
            if (send(asking, reason)) setAsking(null);
          }}
          onClose={() => setAsking(null)}
        >
          <ReasonField
            id="nd-approval-other-reason"
            label={t("fields.approvals_answer.reason.label")}
            value={reason}
            onChange={setReason}
            errorKey={errors["reason"]}
          />
        </ConfirmDialog>
      )}
    </div>
  );
}

export function ApprovalDetailScreen({ client, io, frame, params }: RouteScreenProps<"R6">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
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
        <DecisionStatus decision={decision} state={approval.state} delivery={approval.delivery} online={io.online()} />
        {/* 資料が変わったら、開いていた理由の欄と選んだ課題を持ち越さない */}
        {approval.state === "waiting" && decision.pending === null ? (
          <Answers key={approval.material_digest} approval={approval} decision={decision} />
        ) : null}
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
