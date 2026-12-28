/**
 * 反映の失敗の知らせ（#2838。設計は docs/nd-factory/detail/pipeline.md の「反映の失敗の知らせ」）。
 *
 *     npm run --silent deploy-notice
 *
 * オーガナイザーが、確認のロールで検証環境の反映の結果を 1 回読む。失敗したコミットと段を 1 回だけ出し、成功に戻ったら済んだことを出す。
 * 出力は Issue にも写されうるので、コミットと段の名前のほかは出さない。AWS の応答と失敗の文には、アカウントと資源の ID が入る。
 * 終了コード: 0 読めた・1 読めないか、知らせた記録を書けない・2 環境変数が無い
 */

import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** 知らせた失敗の記録。成功に戻るまで残す */
const STATE_FILE = fileURLToPath(new URL("../../../.ndf/deploy-notice.json", import.meta.url));

/** 一度に読む実行の数。終わっていない・置き換えられた実行を飛ばしても、終わった実行に届く数にする */
const EXECUTIONS_TO_READ = 100;
const AWS_TIMEOUT_MS = 60_000;
const UNKNOWN = "不明";

/** aws の 1 回の実行の結果。起動できないか時間切れなら `status` は null */
export type AwsResult = { status: number | null; stdout: string; stderr: string };
/** aws を起動する関数。テストでは偽のものに差し替える */
export type AwsRun = (args: readonly string[]) => AwsResult;

const executionList = z.object({
  pipelineExecutionSummaries: z.array(
    z.object({ pipelineExecutionId: z.string(), status: z.string(), sourceRevisions: z.array(z.object({ revisionId: z.string().optional() })).optional() }),
  ),
});
const actionList = z.object({ actionExecutionDetails: z.array(z.object({ stageName: z.string(), status: z.string() })) });
/** `stages` は、今の続いた失敗のうち、もう知らせた段 */
const stateFile = z.object({ stages: z.array(z.string()).min(1) });

/** 反映の結果を読めない理由。文は ID を含まないものだけにする */
class Unreadable extends Error {}

function runAws(args: readonly string[]): AwsResult {
  const { error, status, stdout, stderr } = spawnSync("aws", args, { encoding: "utf8", timeout: AWS_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return error ? { status: null, stdout: "", stderr: "" } : { status, stdout, stderr };
}

/** aws の失敗の文は ARN を含むので、エラーの種類の名前だけを取り出す */
function read<T>(aws: AwsRun, shape: z.ZodType<T>, args: readonly string[]): T {
  const { status, stdout, stderr } = aws([...args, "--output", "json"]);
  if (status === null) throw new Unreadable("aws を起動できないか、時間切れになった");
  if (status !== 0) throw new Unreadable(/An error occurred \(([A-Za-z]+)\)/.exec(stderr)?.[1] ?? "AWS の認証が無いか、AWS につながらない");
  try {
    return shape.parse(JSON.parse(stdout));
  } catch {
    throw new Unreadable("aws の応答の形が違う");
  }
}

/** 知らせた段。記録が無いか壊れていれば、まだ知らせていないとみなす */
function notifiedStages(file: string): string[] {
  try {
    return stateFile.parse(JSON.parse(readFileSync(file, "utf8"))).stages;
  } catch {
    return [];
  }
}

function linesOf(pipeline: string, file: string, aws: AwsRun): { lines: string[]; record: () => void } {
  const executions = read(aws, executionList, ["codepipeline", "list-pipeline-executions", "--pipeline-name", pipeline, "--max-items", String(EXECUTIONS_TO_READ)]).pipelineExecutionSummaries;
  const notified = notifiedStages(file);
  // 新しい順。置き換えられた（Superseded）・止めた・動いている実行は、失敗にも成功にも数えない
  const latest = executions.find(({ status }) => status === "Failed" || status === "Succeeded");
  const running = executions.some(({ status }) => status === "InProgress") ? ["反映の途中の実行がある。終わった後に、もう一度打つ"] : [];
  const quiet = { lines: ["新しい知らせは無い", ...running], record: () => {} };
  if (latest === undefined) return quiet;

  const revision = latest.sourceRevisions?.[0]?.revisionId ?? "";
  const commit = /^[0-9a-f]{40}$/.test(revision) ? revision : UNKNOWN;
  if (latest.status === "Succeeded") {
    if (notified.length === 0) return quiet;
    return { lines: [`検証環境への反映が成功に戻った。前に知らせた失敗は済んだ。コミット: ${commit}`, ...running], record: () => rmSync(file, { force: true }) };
  }

  const actions = read(aws, actionList, ["codepipeline", "list-action-executions", "--pipeline-name", pipeline, "--filter", `pipelineExecutionId=${latest.pipelineExecutionId}`]);
  const stageName = actions.actionExecutionDetails.find(({ status }) => status === "Failed")?.stageName ?? "";
  const stage = /^[A-Za-z]+$/.test(stageName) ? stageName : UNKNOWN;
  if (notified.includes(stage)) return quiet;
  return {
    lines: [`検証環境への反映が失敗した。コミット: ${commit}、止まった段: ${stage}`, "同じ段の失敗は、成功に戻るまで知らせ直さない", ...running],
    record: () => writeFileSync(file, `${JSON.stringify({ stages: [...notified, stage] })}\n`),
  };
}

export function mainDeployNotice(
  env: Readonly<Record<string, string | undefined>>,
  deps: { file?: string; aws?: AwsRun; out?: (line: string) => void; err?: (line: string) => void } = {},
): 0 | 1 | 2 {
  const { file = STATE_FILE, aws = runAws, out = (line) => console.log(line), err = (line) => console.error(line) } = deps;
  const installation = env["CHECK_INSTALLATION"];
  if (!installation || !env["AWS_REGION"]) {
    err("deploy-notice: 環境変数 CHECK_INSTALLATION と AWS_REGION が要る（docs/operations/develop-with-nd-factory.md の「検証環境の AWS を確かめる」）");
    return 2;
  }
  try {
    const { lines, record } = linesOf(`${installation}-pipeline`, file, aws);
    // 記録に失敗しても知らせを失わないよう、出してから記録する
    for (const line of lines) out(line);
    record();
    return 0;
  } catch (error) {
    err(error instanceof Unreadable ? `deploy-notice: 反映の結果を読めない: ${error.message}` : "deploy-notice: 知らせた記録（.ndf/deploy-notice.json）を書けない。次も同じ知らせが出る");
    return 1;
  }
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = mainDeployNotice(process.env);
}
