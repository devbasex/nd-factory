// 反映が止まっている知らせ（#1333）。反映のパイプラインの実行が失敗するたびに起き、終わった実行を新しい順に見て、
// 失敗が STALL_THRESHOLD 回続いたちょうどその時に、運用の知らせのトピックへ「反映が止まっている」を 1 通だけ送る。
// 1 回ごとの失敗は、今までどおり実行の失敗の知らせ（pipeline-stack.ts の FailedNotice）が送る。
// 続いた回数が閾値を超えた後の失敗では送り直さない（同じ知らせを失敗のたびに重ねない）。成功が 1 度挟まれば数え直す。
// Lambda の実行環境が持つ AWS SDK だけを使い、アセットを作らないようインラインのコードで載せる。
// 単体テスト（infra/test/deploy-stall.test.ts）は、載せる文字列そのものを評価する

// 何回続けて失敗したら止まっているとみなすか
export const STALL_THRESHOLD = 2;

// 一度に読む実行の数。まとめの入口で待つ間に置き換えられた実行（SUPERSEDED）と、止めた実行を飛ばしても、
// 閾値の分の終わった実行を読めるよう、API の上限まで読む
const EXECUTIONS_TO_READ = 100;

// 知らせのトピックの ARN を受ける環境変数
export const STALL_TOPIC_ENV = "NOTIFY_TOPIC_ARN";

export const DEPLOY_STALL_CODE = `const { CodePipelineClient, ListPipelineExecutionsCommand } = require("@aws-sdk/client-codepipeline");
const { SNSClient, PublishCommand } = require("@aws-sdk/client-sns");
const pipelines = new CodePipelineClient({});
const sns = new SNSClient({});
// 新しい順の実行の状態から、新しい方から続いた失敗の数を数える。動いている・置き換えられた・止めた実行は飛ばし、成功で止める
function failedInRow(statuses) {
  let count = 0;
  for (const status of statuses) {
    if (status === "Failed") count += 1;
    else if (status === "Succeeded") break;
  }
  return count;
}
exports.handler = async (event) => {
  const pipeline = event.detail.pipeline;
  const out = await pipelines.send(new ListPipelineExecutionsCommand({ pipelineName: pipeline, maxResults: ${EXECUTIONS_TO_READ} }));
  const executions = out.pipelineExecutionSummaries ?? [];
  const count = failedInRow(executions.map((e) => e.status));
  if (count !== ${STALL_THRESHOLD}) return { notified: false, failedInRow: count };
  const failed = executions.filter((e) => e.status === "Failed").slice(0, count).map((e) => e.pipelineExecutionId);
  await sns.send(new PublishCommand({
    TopicArn: process.env.${STALL_TOPIC_ENV},
    Subject: "反映が止まっている: " + pipeline,
    Message: [
      "反映のパイプライン " + pipeline + " の実行が " + count + " 回続けて失敗した。新しい変更は運用する環境へ届いていない。",
      "失敗した実行: " + failed.join(", "),
      "反映の段の記録と、アプリのスタックの状態を確かめる。スタックが UPDATE_ROLLBACK_FAILED なら、次の更新を受け付けない。",
      "この知らせは、次に成功するまで送り直さない。",
    ].join("\\n"),
  }));
  return { notified: true, failedInRow: count };
};
`;
