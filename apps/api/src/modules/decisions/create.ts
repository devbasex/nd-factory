import type { ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import { approvalCodec, type ApprovalGate, approvalRefCodec, materialPartCodec } from "@nd-factory/contracts/rows/decisions";
import { type LaneRow, sprintCodec, sprintKey } from "@nd-factory/contracts/rows/sprints";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { newId } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { redact } from "@nd-factory/core/redact";
import { noticeWrites } from "../notices/create.ts";
import { load } from "../projects/rows.ts";
import { changeSprint } from "../sprints/rows.ts";
import { approvalRequested, numberOf } from "../sprints/state.ts";
import { cleanMaterial, fitted, materialParts } from "./material.ts";
import { cleanText } from "./urls.ts";

// nd ランタイムが送った承認資料から、承認の依頼を作る

// 区分は止まった工程の名前で決める。本文を読んで推し量らない
const GATES: Readonly<Record<string, ApprovalGate>> = { approve_design: "design", approve_merge: "merge" };
const TITLE_MAX = 200;

// 依頼・資料・通知と、レーンの課題に結ぶ ID を 1 つのトランザクションで書く。資料の無い依頼も、依頼の 2 つある承認も残さない。
// 応答を失った送り直しには、書かずに recorded を返す
export async function createApproval(db: Parameters<typeof changeSprint>[0], lane: LaneRow, request: ApprovalRequest, clock: Clock, log: Logger): Promise<"recorded" | "closed"> {
  const now = clock.iso();
  const approvalId = newId("apr", clock);
  const at = { project_id: lane.project_id, sprint_id: lane.sprint_id };
  const issue = lane.issues.find((i) => numberOf(i.issue) === request.issue);
  const sprint = await load(db, sprintCodec, sprintKey(at), "sprints");
  if (issue === undefined || sprint === null) return "closed";
  const create = (item: NonNullable<TransactItem["item"]>): TransactItem => putIfAbsent({ table: "decisions", item, onConflict: "fail" });
  const extra = [
    create(
      rowToCreate(approvalCodec, {
        ...at,
        version: 1,
        approval_id: approvalId,
        lane_id: lane.lane_id,
        issue: issue.issue,
        gate: GATES[request.step] ?? "other",
        title: fitted(redact(request.what) as string, TITLE_MAX, cleanText).text,
        ...(issue.pr === undefined ? {} : { pr: issue.pr }),
        material_digest: request.digest,
        state: "waiting",
        waiting_since: now,
      }),
    ),
    create(rowToCreate(approvalRefCodec, { approval_id: approvalId, project_id: lane.project_id })),
    ...materialParts(approvalId, cleanMaterial(request.material)).map((part) => create(rowToCreate(materialPartCodec, part))),
    ...(await noticeWrites(db, { project_id: lane.project_id, kind: "approval", target_id: approvalId, started_by: sprint.row.started_by, issues: [issue] }, now)),
  ];
  const lanes = await changeSprint(
    db,
    at,
    now,
    (read) => {
      const row = read.lanes.get(lane.lane_id)?.row;
      const change = row === undefined ? null : approvalRequested(row, request, approvalId, now);
      return change === null ? [] : [change];
    },
    { extra, log },
  );
  // 並んだ書き込みに外れ続けた。作ったと言わず、マシンに送り直させる
  if (lanes === null) throw new Error("承認の依頼を書けない");
  const row = lanes.get(lane.lane_id);
  const approval = row?.generation === request.generation ? row.issues.find((i) => numberOf(i.issue) === request.issue)?.approval : undefined;
  return approval?.digest === request.digest && approval.id !== undefined ? "recorded" : "closed";
}
