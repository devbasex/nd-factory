import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type AwsRun, mainDeployNotice } from "../checks/src/deploy-notice.ts";
import { useTempTree } from "./support/temp-tree.ts";

// 反映の失敗の知らせ（#2838）。偽の aws と一時のディレクトリだけを使う

const { tempDir } = useTempTree("deploy-notice-");
const ACCOUNT = "123456789012";
const ENV = { CHECK_INSTALLATION: "acme-dev", AWS_REGION: "us-west-2" };
const commitOf = (n: number) => String(n).repeat(40);

type Execution = { n: number; status: string; stage?: string };

/** 新しい順の実行を返す偽の aws。応答には、本物と同じくアカウントと資源の ID を混ぜる */
const fakeAws =
  (executions: readonly Execution[]): AwsRun =>
  (args) => {
    const reply = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
    if (args[1] === "list-pipeline-executions")
      return reply({
        pipelineExecutionSummaries: executions.map(({ n, status }) => ({
          pipelineExecutionId: `execution-${n}`,
          status,
          sourceRevisions: [{ actionName: "Source", revisionId: commitOf(n), revisionUrl: `https://example.com/${ACCOUNT}` }],
        })),
      });
    const one = executions.find(({ n }) => args.includes(`pipelineExecutionId=execution-${n}`));
    return reply({
      actionExecutionDetails: [
        { stageName: one?.stage, status: "Failed", output: { executionResult: { externalExecutionId: `acme-dev-deploy:${ACCOUNT}` } } },
        { stageName: "Source", status: "Succeeded" },
      ],
    });
  };

/** 同じ記録のファイルで続けて打つ */
function watcher() {
  const file = join(tempDir("deploy-notice-"), "deploy-notice.json");
  const run = (aws: AwsRun, env: Record<string, string> = ENV) => {
    const lines: string[] = [];
    const code = mainDeployNotice(env, { file, aws, out: (line) => lines.push(line), err: (line) => lines.push(line) });
    return { code, text: lines.join("\n") };
  };
  return { file, run, see: (...executions: Execution[]) => run(fakeAws(executions)).text };
}

const FAILED = "反映が失敗した";
const RECOVERED = "成功に戻った";

describe("反映の失敗の知らせ", () => {
  it("反映が失敗すると、失敗したコミットと止まった段を 1 回だけ出し、続く失敗では出さない", () => {
    const { see } = watcher();
    const first = see({ n: 2, status: "Failed", stage: "Deploy" }, { n: 1, status: "Succeeded" });
    expect(first).toContain(FAILED);
    expect(first).toContain(commitOf(2));
    expect(first).toContain("Deploy");
    expect(see({ n: 2, status: "Failed", stage: "Deploy" })).not.toContain(FAILED);
    expect(see({ n: 3, status: "Failed", stage: "Deploy" }, { n: 2, status: "Failed", stage: "Deploy" })).not.toContain(FAILED);
  });

  it("成功に戻ると済んだことを 1 回だけ出し、その後の失敗はまた知らせる", () => {
    const { see } = watcher();
    see({ n: 1, status: "Failed", stage: "Deploy" });
    expect(see({ n: 2, status: "Succeeded" }, { n: 1, status: "Failed" })).toContain(RECOVERED);
    expect(see({ n: 2, status: "Succeeded" })).not.toContain(RECOVERED);
    expect(see({ n: 3, status: "Failed", stage: "Deploy" })).toContain(FAILED);
  });

  it("失敗が続く間に止まる段が変われば、別の失敗として段ごとに 1 回出す", () => {
    const { see } = watcher();
    see({ n: 1, status: "Failed", stage: "Prepare" });
    expect(see({ n: 2, status: "Failed", stage: "Deploy" })).toContain("Deploy");
    expect(see({ n: 3, status: "Failed", stage: "Prepare" })).not.toContain(FAILED);
  });

  it.each(["Superseded", "Stopped", "InProgress"])("%s の実行を、失敗にも成功にも数えない", (status) => {
    const { see } = watcher();
    expect(see({ n: 2, status }, { n: 1, status: "Succeeded" })).not.toContain(FAILED);
    see({ n: 3, status: "Failed", stage: "Deploy" });
    const later = see({ n: 4, status }, { n: 3, status: "Failed", stage: "Deploy" });
    expect(later).not.toContain(FAILED);
    expect(later).not.toContain(RECOVERED);
  });

  it("アカウントと資源の ID を、知らせにも、読めないときの文にも出さない", () => {
    const { see, run, file } = watcher();
    const denied = run(() => ({
      status: 254,
      stdout: "",
      stderr: `An error occurred (AccessDeniedException) when calling the ListPipelineExecutions operation: User: ${ACCOUNT}/acme-dev-check is not authorized`,
    }));
    expect(denied.code).toBe(1);
    expect(denied.text).toContain("AccessDeniedException");
    expect(existsSync(file)).toBe(false);
    const broken = run(() => ({ status: 0, stdout: `{"account":"${ACCOUNT}"`, stderr: "" }));
    expect(broken.code).toBe(1);
    const texts = [denied.text, broken.text, see({ n: 1, status: "Failed", stage: `Deploy-${ACCOUNT}` }), see({ n: 2, status: "Succeeded" })];
    for (const text of texts) expect(text).not.toMatch(new RegExp(`${ACCOUNT}|acme|execution-`));
  });

  it("環境変数が無ければ、AWS を呼ばずに 2 で終わる", () => {
    const { run } = watcher();
    const unused: AwsRun = () => {
      throw new Error("呼ばない");
    };
    expect(run(unused, { AWS_REGION: "us-west-2" }).code).toBe(2);
  });
});
