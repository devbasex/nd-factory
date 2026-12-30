// 反映のパイプラインの今の状態を、確認のロールの aws で読む。反映の失敗の知らせ（deploy-notice.ts）と急ぎの反映（deploy-now.ts）が使う

import { spawnSync } from "node:child_process";
import { DEPLOY_GATE_REASON } from "@nd-factory/contracts/deploy-batching";
import { z } from "zod";

/** 一度に読む実行の数。終わっていない・置き換えられた実行を飛ばしても、終わった実行に届く数にする */
const EXECUTIONS_TO_READ = 100;
const TIMEOUT_MS = 60_000;

/** コマンドの 1 回の実行の結果。起動できないか時間切れなら `status` は null */
type CommandResult = { status: number | null; stdout: string; stderr: string };
/** コマンド（aws か git）を起動する関数。テストでは偽のものに差し替える */
export type CommandRun = (args: readonly string[]) => CommandResult;

/** 状態を読めない理由。文は ID を含まないものだけにする */
export class Unreadable extends Error {}

const command =
  (name: string): CommandRun =>
  (args) => {
    const { error, status, stdout, stderr } = spawnSync(name, args, { encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    return error ? { status: null, stdout: "", stderr: "" } : { status, stdout, stderr };
  };
export const runAws = command("aws");
export const runGit = command("git");

/** aws の失敗の文は ARN を含むので、エラーの種類の名前だけを取り出す */
export function readAws<T>(aws: CommandRun, shape: z.ZodType<T>, args: readonly string[]): T {
  const { status, stdout, stderr } = aws([...args, "--output", "json"]);
  if (status === null) throw new Unreadable("aws を起動できないか、時間切れになった");
  if (status !== 0) throw new Unreadable(/An error occurred \(([A-Za-z]+)\)/.exec(stderr)?.[1] ?? "AWS の認証が無いか、AWS につながらない");
  try {
    return shape.parse(JSON.parse(stdout));
  } catch {
    throw new Unreadable("aws の応答の形が違う");
  }
}

const executionList = z.object({
  pipelineExecutionSummaries: z.array(
    z.object({ pipelineExecutionId: z.string(), status: z.string(), sourceRevisions: z.array(z.object({ revisionId: z.string().optional() })).optional() }),
  ),
});
const actionList = z.object({
  actionExecutionDetails: z.array(z.object({ stageName: z.string(), status: z.string(), startTime: z.union([z.string(), z.number()]).optional() })),
});
const execution = z.object({ pipelineExecutionId: z.string() });
const pipelineState = z.object({
  stageStates: z.array(
    z.object({
      stageName: z.string(),
      inboundTransitionState: z.object({ enabled: z.boolean(), disabledReason: z.string().optional() }).optional(),
      inboundExecution: execution.optional(),
      inboundExecutions: z.array(execution).optional(),
      latestExecution: execution.optional(),
    }),
  ),
});

/** 実行。`commit` は、読めなければ undefined */
export type Execution = { id: string; status: string; commit: string | undefined };

/** 新しい順の実行 */
export function executionsOf(aws: CommandRun, pipeline: string): Execution[] {
  const args = ["codepipeline", "list-pipeline-executions", "--pipeline-name", pipeline, "--max-items", String(EXECUTIONS_TO_READ)];
  return readAws(aws, executionList, args).pipelineExecutionSummaries.map(({ pipelineExecutionId, status, sourceRevisions }) => {
    const revision = sourceRevisions?.[0]?.revisionId ?? "";
    return { id: pipelineExecutionId, status, commit: /^[0-9a-f]{40}$/.test(revision) ? revision : undefined };
  });
}

export const actionsOf = (aws: CommandRun, pipeline: string, id: string) =>
  readAws(aws, actionList, ["codepipeline", "list-action-executions", "--pipeline-name", pipeline, "--filter", `pipelineExecutionId=${id}`]).actionExecutionDetails;

/**
 * まとめの入口（取る段の次の段の入口）。`closed` は、まとめの関数が閉じたなら batching、ほかの理由なら held、開いていれば null。
 * `waiting` は、入口で待っている実行の ID。`latest` は、入口を最後に通った実行の ID
 */
export type Gate = { stage: string; closed: "batching" | "held" | null; waiting: string | undefined; latest: string | undefined };

export function gateOf(aws: CommandRun, pipeline: string): Gate {
  const stage = readAws(aws, pipelineState, ["codepipeline", "get-pipeline-state", "--name", pipeline]).stageStates[1];
  if (stage === undefined) throw new Unreadable("パイプラインに、まとめの入口の段が無い");
  const { enabled = true, disabledReason } = stage.inboundTransitionState ?? {};
  return {
    stage: stage.stageName,
    closed: enabled ? null : disabledReason === DEPLOY_GATE_REASON ? "batching" : "held",
    waiting: (stage.inboundExecution ?? stage.inboundExecutions?.[0])?.pipelineExecutionId,
    latest: stage.latestExecution?.pipelineExecutionId,
  };
}
