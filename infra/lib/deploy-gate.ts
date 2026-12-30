import { DEPLOY_GATE_REASON } from "@nd-factory/contracts/deploy-batching";

// まとめの関数（docs/nd-factory/deploy-batching.md の「まとめの入口の開け閉め」）。取る段の次の段の入口（まとめの入口）を、
// 前の反映を始めてから間隔の長さがたつごとに 1 回だけ開ける。閉じている間に来た実行は AWS が新しいものに置き換えるので、最後の 1 つだけが進む。
// 1 分ごとの起動と、入口の次の段が始まった知らせで動き、どちらでも合図の中身を使わず、今の状態を読んで決める。
// `{ deployNow: { reason } }` を渡すと急ぎの反映になり、待っている実行があれば、理由をログに残して入口を開ける。
// deploy-stall.ts と同じく、インラインのコードで載せる（4,096 文字まで）。単体テスト（infra/test/deploy-gate.test.ts）は、載せる文字列そのものを評価する

// まとめの関数が受ける環境変数。パイプラインの名前と、入口の段の名前
export const GATE_PIPELINE_ENV = "PIPELINE_NAME";
export const GATE_STAGE_ENV = "GATE_STAGE";

export const deployGateCode = (intervalMinutes: number): string => `const { CodePipelineClient, GetPipelineStateCommand, ListActionExecutionsCommand, EnableStageTransitionCommand, DisableStageTransitionCommand } = require("@aws-sdk/client-codepipeline");
const client = new CodePipelineClient({});
const { ${GATE_PIPELINE_ENV}: pipelineName, ${GATE_STAGE_ENV}: stageName } = process.env;
const REASON = ${JSON.stringify(DEPLOY_GATE_REASON)};
const gate = { pipelineName, stageName, transitionType: "Inbound" };
// 段で最も新しい実行の、最初のアクションが始まった時刻。やり直しは同じ実行なので、最も早いものを見る。始まっていなければ 0
async function startedAt(latest) {
  if (!latest) return 0;
  const out = await client.send(new ListActionExecutionsCommand({ pipelineName, filter: { pipelineExecutionId: latest.pipelineExecutionId } }));
  const starts = (out.actionExecutionDetails ?? []).filter((a) => a.stageName === stageName && a.startTime).map((a) => a.startTime.getTime());
  if (starts.length > 0) return Math.min(...starts);
  // 段に入った直後で、アクションがまだ一覧に出ていない
  return latest.status === "InProgress" ? Date.now() : 0;
}
exports.handler = async (event) => {
  const { stageStates = [] } = await client.send(new GetPipelineStateCommand({ name: pipelineName }));
  const stage = stageStates.find((s) => s.stageName === stageName);
  if (!stage) throw new Error("まとめの入口の段がパイプラインに無い");
  const { enabled = true, disabledReason, lastChangedAt } = stage.inboundTransitionState ?? {};
  const closedHere = !enabled && disabledReason === REASON;
  if (event?.deployNow) {
    const { reason } = event.deployNow;
    if (typeof reason !== "string" || reason.trim() === "") return { opened: false, why: "no_reason" };
    if (enabled) return { opened: false, why: "already_open" };
    if (!closedHere) return { opened: false, why: "held" };
    const waiting = stage.inboundExecution ?? stage.inboundExecutions?.[0];
    if (!waiting) return { opened: false, why: "nothing_waiting" };
    console.log(JSON.stringify({ event: "deploy_now", reason, execution: waiting.pipelineExecutionId }));
    await client.send(new EnableStageTransitionCommand(gate));
    return { opened: true };
  }
  // ほかの理由で閉じた入口は、人が止めたものなので触らない
  if (!enabled && !closedHere) return { action: "held" };
  const started = await startedAt(stage.latestExecution);
  if (enabled && started > 0 && started >= (lastChangedAt?.getTime() ?? 0)) {
    await client.send(new DisableStageTransitionCommand({ ...gate, reason: REASON }));
    return { action: "close" };
  }
  if (closedHere && Date.now() - started >= ${intervalMinutes} * 60000) {
    await client.send(new EnableStageTransitionCommand(gate));
    return { action: "open" };
  }
  return { action: "none" };
};
`;
