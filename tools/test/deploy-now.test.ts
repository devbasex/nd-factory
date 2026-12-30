import { writeFileSync } from "node:fs";
import { DEPLOY_GATE_REASON } from "@nd-factory/contracts/deploy-batching";
import { describe, expect, it } from "vitest";
import { mainDeployNow } from "../checks/src/deploy-now.ts";
import type { CommandRun } from "../checks/src/deploy-pipeline.ts";

// 急ぎの反映のコマンド（docs/nd-factory/deploy-batching.md の「急ぎの反映」）。偽の aws と git だけを使う

const ENV = { CHECK_INSTALLATION: "acme-dev", AWS_REGION: "us-west-2" };
const WAITING = "2".repeat(40);
const COMMIT = "1".repeat(40);

type World = { waiting?: boolean; contains?: number; answer?: { opened: boolean; why?: string }; functionError?: string };

function run(args: readonly string[], { waiting = true, contains = 0, answer = { opened: true }, functionError }: World = {}) {
  const invoked: unknown[] = [];
  const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  const aws: CommandRun = (command) => {
    if (command[1] === "list-pipeline-executions") return ok({ pipelineExecutionSummaries: [{ pipelineExecutionId: "execution-2", status: "InProgress", sourceRevisions: [{ revisionId: WAITING }] }] });
    if (command[1] === "get-pipeline-state")
      return ok({
        stageStates: [
          { stageName: "Source" },
          { stageName: "SessionImageCheck", inboundTransitionState: { enabled: false, disabledReason: DEPLOY_GATE_REASON }, ...(waiting ? { inboundExecution: { pipelineExecutionId: "execution-2" } } : {}) },
        ],
      });
    invoked.push([command[command.indexOf("--function-name") + 1], JSON.parse(command[command.indexOf("--payload") + 1]!)]);
    writeFileSync(command.find((arg) => arg.endsWith(".json"))!, JSON.stringify(answer));
    return ok({ StatusCode: 200, ...(functionError === undefined ? {} : { FunctionError: functionError }) });
  };
  const git: CommandRun = (command) => {
    expect(command.slice(-2)).toEqual([COMMIT, WAITING]);
    return { status: contains, stdout: "", stderr: "" };
  };
  const lines: string[] = [];
  const code = mainDeployNow(args, ENV, { aws, git, out: (line) => lines.push(line), err: (line) => lines.push(line) });
  return { code, invoked, text: lines.join("\n") };
}

describe("急ぎの反映のコマンド", () => {
  it("待っている反映が渡したコミットを含めば、コミットを見せ、理由を付けてまとめの関数を呼ぶ", () => {
    const { code, invoked, text } = run([COMMIT, "--reason", "反映を止めた不具合の直し"]);
    expect(code).toBe(0);
    expect(text).toContain(WAITING);
    expect(invoked).toEqual([["acme-dev-pipeline-gate", { deployNow: { reason: "反映を止めた不具合の直し" } }]]);
  });

  it.each([
    ["理由が無い", [COMMIT]],
    ["理由が空", [COMMIT, "--reason", " "]],
    ["コミットが無い", ["--reason", "急ぐ"]],
    ["コミットの形でない", ["--upload-pack=x", "--reason", "急ぐ"]],
  ])("%sなら、関数を呼ばずに断る", (_, args) => {
    const { code, invoked } = run(args);
    expect(code).toBe(2);
    expect(invoked).toEqual([]);
  });

  it.each([
    ["待っている反映が無い", { waiting: false }],
    ["待っている反映が、渡したコミットを含まない（main に入っていないものも）", { contains: 1 }],
    ["コミットが手元に無い", { contains: 128 }],
  ] satisfies [string, World][])("%sなら、関数を呼ばずに理由を出す", (_, world) => {
    const { code, invoked, text } = run([COMMIT, "--reason", "急ぐ"], world);
    expect(code).toBe(1);
    expect(invoked).toEqual([]);
    expect(text).toContain("始めない");
  });

  it("人が止めた入口を関数が断ったら、始めていないと分かる", () => {
    const { code, text } = run([COMMIT, "--reason", "急ぐ"], { answer: { opened: false, why: "held" } });
    expect(code).toBe(1);
    expect(text).toContain("人が止めている");
  });

  it("関数が失敗したら、始めたと言わない", () => {
    expect(run([COMMIT, "--reason", "急ぐ"], { functionError: "Unhandled" }).code).toBe(1);
  });
});
