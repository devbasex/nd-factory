import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEPLOY_GATE_REASON, DEPLOY_INTERVAL_MINUTES } from "@nd-factory/contracts/deploy-batching";
import { describe, expect, it } from "vitest";
import { mainDeployNotice } from "../checks/src/deploy-notice.ts";
import type { CommandRun } from "../checks/src/deploy-pipeline.ts";
import { useTempTree } from "./support/temp-tree.ts";

// 反映の失敗の知らせ（#2838）。偽の aws と一時のディレクトリだけを使う

const { tempDir } = useTempTree("deploy-notice-");
const ACCOUNT = "123456789012";
const ENV = { CHECK_INSTALLATION: "acme-dev", AWS_REGION: "us-west-2" };
const commitOf = (n: number) => String(n).repeat(40);

type Execution = { n: number; status: string; stage?: string };
const NOW = Date.parse("2026-12-30T05:00:00Z");
const MINUTE = 60_000;
const GATE = "SessionImageCheck";

/** まとめの入口。`closedBy` は閉じた理由、`waiting` は待っている実行、`started` は最後の反映を始めてからの分 */
type Gate = { closedBy?: string; waiting?: number; started?: number };
/** 手元の Git の履歴の 1 件のマージ。`n` はマージのコミット、`age` はマージしてからの分 */
type Merge = { n: number; title: string; files: string[]; age?: number };

/** 新しい順の実行を返す偽の aws。応答には、本物と同じくアカウントと資源の ID を混ぜる */
const fakeAws =
  (executions: readonly Execution[], { closedBy, waiting, started = 0 }: Gate = {}): CommandRun =>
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
    if (args[1] === "get-pipeline-state")
      return reply({
        stageStates: [
          { stageName: "Source" },
          {
            stageName: GATE,
            inboundTransitionState: closedBy === undefined ? { enabled: true } : { enabled: false, disabledReason: closedBy, lastChangedBy: `arn:aws:iam::${ACCOUNT}:role/acme` },
            latestExecution: { pipelineExecutionId: "execution-passed" },
            ...(waiting === undefined ? {} : { inboundExecution: { pipelineExecutionId: `execution-${waiting}` } }),
          },
        ],
      });
    if (args.includes("pipelineExecutionId=execution-passed"))
      return reply({ actionExecutionDetails: [{ stageName: GATE, status: "Succeeded", startTime: new Date(NOW - started * MINUTE).toISOString() }] });
    const one = executions.find(({ n }) => args.includes(`pipelineExecutionId=execution-${n}`));
    return reply({
      actionExecutionDetails: [
        { stageName: one?.stage, status: "Failed", output: { executionResult: { externalExecutionId: `acme-dev-deploy:${ACCOUNT}` } } },
        { stageName: "Source", status: "Succeeded" },
      ],
    });
  };

/** 番号の小さい順にマージが並ぶ履歴の偽の git。範囲のどちらかが `missing` なら、手元に無いとする */
const fakeGit =
  (merges: readonly Merge[] = [], missing: readonly number[] = []): CommandRun =>
  (args) => {
    const [from, to] = args.find((arg) => arg.includes(".."))!.split("..").map((name) => (name === "origin/main" ? 9 : Number(name[0])));
    if (missing.some((n) => n === from || n === to)) return { status: 128, stdout: "", stderr: "fatal: bad object" };
    const records = merges
      .filter(({ n }) => n > from! && n <= to!)
      .reverse()
      .map(({ n, title, files, age = 0 }) => `\x1e${n}\x1f${(NOW - age * MINUTE) / 1000}\x1fMerge pull request #10${n} from acme/run\x1f${title}\n\x1f\n\n${files.join("\n")}\n`);
    return { status: 0, stdout: records.join(""), stderr: "" };
  };

/** 同じ記録のファイルで続けて打つ */
function watcher() {
  const file = join(tempDir("deploy-notice-"), "deploy-notice.json");
  const run = (aws: CommandRun, env: Record<string, string> = ENV, git = fakeGit()) => {
    const lines: string[] = [];
    const code = mainDeployNotice(env, { file, aws, git, now: NOW, out: (line) => lines.push(line), err: (line) => lines.push(line) });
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
    const unused: CommandRun = () => {
      throw new Error("呼ばない");
    };
    expect(run(unused, { AWS_REGION: "us-west-2" }).code).toBe(2);
  });

  it("失敗した反映にまとめて入ったマージだけを、反映の要るものかと一緒に並べる", () => {
    const { run } = watcher();
    const executions = [{ n: 5, status: "Failed", stage: "Prepare" }, { n: 3, status: "Superseded" }, { n: 2, status: "Failed", stage: "Prepare" }, { n: 1, status: "Succeeded" }];
    const git = fakeGit([
      { n: 1, title: "前の反映", files: ["infra/lib/a.ts"] },
      { n: 2, title: "失敗した前の回", files: ["apps/api/src/a.ts"] },
      { n: 4, title: "文書だけ", files: ["docs/nd-factory/plan.md"] },
      { n: 5, title: "コードと文書", files: ["docs/nd-factory/plan.md", "packages/core/src/a.ts"] },
      { n: 6, title: "後のマージ", files: ["issues/a.md"] },
    ]);
    const lines = run(fakeAws(executions), ENV, git).text.split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toEqual(["- #105 コードと文書（反映の要るマージ）", "- #104 文書だけ（反映の要らないマージ）", "- #102 失敗した前の回（反映の要るマージ）"]);
  });

  it("コミットが手元に無ければ、一覧の代わりに git fetch を打つことを出し、失敗は知らせる", () => {
    const { text, code } = watcher().run(fakeAws([{ n: 2, status: "Failed", stage: "Deploy" }, { n: 1, status: "Succeeded" }]), ENV, fakeGit([], [1]));
    expect(code).toBe(0);
    expect(text).toContain(FAILED);
    expect(text).toContain("git fetch");
  });
});

describe("まとめて待っている反映と、始まらない反映", () => {
  const WAITING = "まとめて待っている反映がある";
  const STUCK = "まとめの入口が開かない";
  const NOT_STARTED = "反映の実行が始まっていない";
  const executions = [{ n: 2, status: "InProgress" }, { n: 1, status: "Succeeded" }];
  const see = (gate: Gate) => watcher().run(fakeAws(executions, gate)).text;

  it("待っている反映を、反映の途中と分けて、次に始まる時刻と一緒に出す", () => {
    const text = see({ closedBy: DEPLOY_GATE_REASON, waiting: 2, started: 20 });
    expect(text).toContain(WAITING);
    expect(text).toContain("2026-12-30 05:40 UTC");
    expect(text).not.toContain("反映の途中");
    expect(see({ closedBy: DEPLOY_GATE_REASON, started: 20 })).toContain("反映の途中");
  });

  it("まとめる間隔を 15 分過ぎても入口が開かなければ知らせる", () => {
    const at = (started: number) => see({ closedBy: DEPLOY_GATE_REASON, waiting: 2, started });
    expect(at(DEPLOY_INTERVAL_MINUTES + 14)).not.toContain(STUCK);
    expect(at(DEPLOY_INTERVAL_MINUTES + 15)).toContain(STUCK);
  });

  it("人が止めた入口は、関数が止まっているとは言わず、人が止めていることを出す", () => {
    const text = see({ closedBy: "stopped", waiting: 2, started: 600 });
    expect(text).toContain("人が止めている");
    expect(text).not.toContain(STUCK);
  });

  it("反映の要るマージから 15 分たっても、それを含む実行が無ければ知らせる", () => {
    const at = (...merges: Merge[]) => watcher().run(fakeAws([{ n: 2, status: "Succeeded" }]), ENV, fakeGit(merges)).text;
    const code = { n: 3, title: "コード", files: ["apps/web/src/a.ts"] };
    expect(at({ ...code, age: 14 })).not.toContain(NOT_STARTED);
    const late = at({ ...code, age: 15 }, { n: 4, title: "文書だけ", files: ["docs/nd-factory/plan.md"], age: 15 });
    expect(late).toContain(NOT_STARTED);
    expect(late).toContain("#103");
    expect(late).not.toContain("#104");
    // 実行に含まれるマージは、始まっている
    expect(at({ ...code, n: 2, age: 600 })).not.toContain(NOT_STARTED);
  });
});
