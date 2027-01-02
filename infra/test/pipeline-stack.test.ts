import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { DEPLOY_INTERVAL_MINUTES, DEPLOY_PATHS } from "@nd-factory/contracts/deploy-batching";
import type { Settings } from "@nd-factory/contracts/settings";
import { App, Stack } from "aws-cdk-lib";
import type { BuildSpec } from "aws-cdk-lib/aws-codebuild";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { ASSEMBLY_DIGEST_SHELL } from "../lib/assembly-digest.ts";
import { deployGateCode } from "../lib/deploy-gate.ts";
import {
  PipelineStack,
  bundleDeployGuard,
  cdkCliVersion,
  deployBuildSpec,
  guardConfig,
  prepareBuildSpec,
} from "../lib/pipeline-stack.ts";
import { GUARD, QUALIFIER } from "./guard-support.ts";
import { PIPELINE_SETTINGS, TEST_ENV, hourlyCostResources, nameViolations, resources, untaggedResources } from "./support.ts";

type Built = { stack: PipelineStack; template: Template };

// BuildSpec は合成のときに文字列になるため、スタックで解いて読む
function specText(spec: BuildSpec): string {
  return new Stack().resolve(spec.toBuildSpec()) as string;
}

function build(s: Settings): Built {
  const stack = new PipelineStack(new App(), "acme-test-pipeline", { env: TEST_ENV, settings: s, appStackName: "acme-test-app" });
  return { stack, template: Template.fromStack(stack) };
}

type Stage = { Name: string; Actions: Array<Record<string, unknown>>; OnFailure?: unknown; BeforeEntry?: unknown };

function stages(template: Template): Stage[] {
  const p = Object.values(resources(template)).find((r) => r.Type === "AWS::CodePipeline::Pipeline");
  return (p?.Properties?.Stages ?? []) as Stage[];
}

function projectBuildSpec(template: Template, name: string): string {
  const p = Object.values(resources(template)).find((r) => r.Type === "AWS::CodeBuild::Project" && r.Properties?.Name === name);
  const source = p?.Properties?.Source as { BuildSpec: unknown };
  return typeof source.BuildSpec === "string" ? source.BuildSpec : JSON.stringify(source.BuildSpec);
}

function rolePolicyFor(template: Template, projectName: string): string {
  const all = resources(template);
  const project = Object.values(all).find((r) => r.Type === "AWS::CodeBuild::Project" && r.Properties?.Name === projectName);
  const roleRef = JSON.stringify(project?.Properties?.ServiceRole);
  const roleId = /"Fn::GetAtt":\["([^"]+)"/.exec(roleRef)?.[1];
  const policies = Object.values(all).filter(
    (r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${roleId}"`),
  );
  return JSON.stringify(policies.map((p) => p.Properties?.PolicyDocument));
}

describe("PipelineStack", () => {
  let built: Built;
  beforeAll(() => {
    built = build(PIPELINE_SETTINGS);
  });

  it("取る → 準備 → 反映 の順に段があり、承認の段を持たない", () => {
    const s = stages(built.template);
    expect(s.map((x) => x.Name)).toEqual(["Source", "Prepare", "Deploy"]);
    const owners = s.map((x) => (x.Actions[0]?.ActionTypeId as { Category: string }).Category);
    expect(owners).toEqual(["Source", "Build", "Build"]);
    for (const x of s) expect(x.Actions).toHaveLength(1);
  });

  it("V2 のパイプラインで、実行の扱いは SUPERSEDED", () => {
    built.template.hasResourceProperties("AWS::CodePipeline::Pipeline", {
      Name: "acme-test-pipeline",
      PipelineType: "V2",
      ExecutionMode: "SUPERSEDED",
    });
  });

  it("反映の入力は準備の出力だけで、準備の変数の名前空間は Prepare", () => {
    const s = stages(built.template);
    const prepare = s[1]!.Actions[0]!;
    const deploy = s[2]!.Actions[0]!;
    expect(prepare.Namespace).toBe("Prepare");
    const prepOut = (prepare.OutputArtifacts as Array<{ Name: string }>).map((a) => a.Name);
    const deployIn = (deploy.InputArtifacts as Array<{ Name: string }>).map((a) => a.Name);
    expect(prepOut).toHaveLength(1);
    expect(deployIn).toEqual(prepOut);
    expect(JSON.stringify(deploy.Configuration)).toContain("#{Prepare.ASSEMBLY_DIGEST}");
  });

  it("承認の段を持たず、準備の要約値をそのまま反映の段へ渡す（#164）", () => {
    const s = stages(built.template);
    expect(s.some((x) => x.Name === "Approve")).toBe(false);
    const deploy = s[2]!.Actions[0]! as { Configuration: Record<string, unknown> };
    expect(JSON.stringify(deploy.Configuration)).toContain("#{Prepare.ASSEMBLY_DIGEST}");
  });

  it("取る段は人が有効にする GitHub との接続で起点のブランチを取る", () => {
    built.template.hasResourceProperties("AWS::CodeStarConnections::Connection", {
      ConnectionName: "acme-test-github",
      ProviderType: "GitHub",
    });
    const source = stages(built.template)[0]!.Actions[0]! as { Configuration: Record<string, unknown> };
    expect(source.Configuration.FullRepositoryId).toBe("example-org/example-app");
    expect(source.Configuration.BranchName).toBe("main");
  });

  it("名前を持つ資源はすべて <prefix>-<environment>- で始まる", () => {
    expect(built.stack.stackName).toBe("acme-test-pipeline");
    expect(nameViolations(built.template, PIPELINE_SETTINGS)).toEqual([]);
  });

  it("すべての資源にタグが付き、時間で費用が掛かる資源が無い", () => {
    expect(untaggedResources(built.stack, PIPELINE_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(built.template)).toEqual([]);
  });

  it("成果物の置き場は暗号化し 7 日で消す", () => {
    built.template.hasResourceProperties("AWS::S3::Bucket", {
      BucketEncryption: Match.anyValue(),
      LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ ExpirationInDays: 7, Status: "Enabled" })]) },
    });
  });

  it("知らせの宛先にメールを購読させ、実行の失敗を知らせる", () => {
    built.template.hasResourceProperties("AWS::SNS::Topic", { TopicName: "acme-test-notify" });
    built.template.hasResourceProperties("AWS::SNS::Subscription", { Protocol: "email", Endpoint: "ops@example.com" });
    built.template.hasResourceProperties("AWS::Events::Rule", {
      Name: "acme-test-pipeline-failed",
      EventPattern: Match.objectLike({ detail: Match.objectLike({ state: ["FAILED"] }) }),
    });
  });

  it("実行の失敗の規則は、失敗の知らせに加えて、失敗が続いたら「反映が止まっている」を送る関数を起こす（#1333）", () => {
    const all = resources(built.template);
    const [ruleId, rule] = Object.entries(all).find(([, r]) => r.Type === "AWS::Events::Rule" && r.Properties?.Name === "acme-test-pipeline-failed")!;
    expect(ruleId).toBeDefined();
    const targets = JSON.stringify(rule.Properties?.Targets);
    const [fnId, fn] = Object.entries(all).find(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === "acme-test-pipeline-stalled")!;
    expect(targets).toContain("NotifyTopic");
    expect(targets).toContain(fnId);
    expect(JSON.stringify(fn.Properties?.Code)).toContain("ListPipelineExecutionsCommand");
    expect(JSON.stringify(fn.Properties?.Environment)).toContain("NotifyTopic");
    // 権限は、このパイプラインの実行の一覧を読むことと、知らせのトピックへ送ることだけ
    const roleId = /"Fn::GetAtt":\["([^"]+)"/.exec(JSON.stringify(fn.Properties?.Role))?.[1];
    const statements = Object.values(all)
      .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${roleId}"`))
      .flatMap((r) => (r.Properties?.PolicyDocument as { Statement: Array<{ Action: unknown; Resource: unknown }> }).Statement);
    expect(statements.map((x) => x.Action).sort()).toEqual(["codepipeline:ListPipelineExecutions", "sns:Publish"]);
    for (const x of statements) expect(JSON.stringify(x.Resource)).toMatch(/Pipeline|NotifyTopic/);
  });

  it("設定のファイルの全文を SSM のパラメーターに持つ", () => {
    const param = Object.values(resources(built.template)).find((r) => r.Type === "AWS::SSM::Parameter");
    expect(param?.Properties?.Name).toBe("/acme/test/settings");
    expect(JSON.parse(param?.Properties?.Value as string)).toEqual(PIPELINE_SETTINGS);
  });

  it("承認の結果を拒む管理の方針を持たない（管理の方針を作らない）", () => {
    built.template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
  });

  it("起点のブランチの、反映の要る置き場を変えた push だけのトリガーを 1 つ持ち、ソースのアクションは変更を検知しない", () => {
    const pipeline = Object.values(resources(built.template)).find((r) => r.Type === "AWS::CodePipeline::Pipeline");
    expect(pipeline?.Properties?.Triggers).toEqual([
      {
        ProviderType: "CodeStarSourceConnection",
        GitConfiguration: { SourceActionName: "Source", Push: [{ Branches: { Includes: ["main"] }, FilePaths: { Includes: [...DEPLOY_PATHS] } }] },
      },
    ]);
    const source = stages(built.template)[0]!.Actions[0]! as { Configuration: Record<string, unknown> };
    expect(source.Configuration.DetectChanges).toBe(false);
  });

  it("まとめの関数は、取る段の次の段の入口だけを開け閉めでき、1 分ごとと、その段が始まったときに動く（#3523）", () => {
    const all = resources(built.template);
    const [gateId, gate] = Object.entries(all).find(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === "acme-test-pipeline-gate")!;
    expect(gate.Properties).toMatchObject({
      Code: { ZipFile: deployGateCode(DEPLOY_INTERVAL_MINUTES) },
      Environment: { Variables: { PIPELINE_NAME: "acme-test-pipeline", GATE_STAGE: "Prepare" } },
    });
    // インラインのコードの上限
    expect(deployGateCode(DEPLOY_INTERVAL_MINUTES).length).toBeLessThanOrEqual(4096);
    const roleId = (gate.Properties?.Role as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0];
    const statements = Object.values(all)
      .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${roleId}"`))
      .flatMap((r) => (r.Properties?.PolicyDocument as { Statement: { Action: string | string[]; Resource: unknown }[] }).Statement)
      .filter(({ Action }) => [Action].flat().some((a) => a.startsWith("codepipeline:")));
    expect(statements.map(({ Action }) => Action)).toEqual([
      ["codepipeline:GetPipelineState", "codepipeline:ListActionExecutions"],
      ["codepipeline:EnableStageTransition", "codepipeline:DisableStageTransition"],
    ]);
    expect(JSON.stringify(statements[1]!.Resource)).toMatch(/"\/Prepare"/);
    const rules = Object.values(all).filter((r) => r.Type === "AWS::Events::Rule" && JSON.stringify(r.Properties?.Targets).includes(`"${gateId}"`));
    expect(rules).toHaveLength(2);
    expect(rules).toContainEqual(expect.objectContaining({ Properties: expect.objectContaining({ ScheduleExpression: "rate(1 minute)" }) }));
    expect(rules).toContainEqual(
      expect.objectContaining({
        Properties: expect.objectContaining({
          EventPattern: expect.objectContaining({ "detail-type": ["CodePipeline Stage Execution State Change"], detail: { stage: ["Prepare"], state: ["STARTED"] } }),
        }),
      }),
    );
  });

  it("パイプラインのスタックの合成は既定の qualifier のまま", () => {
    const app = new App();
    new PipelineStack(app, "acme-test-pipeline", { env: TEST_ENV, settings: PIPELINE_SETTINGS, appStackName: "acme-test-app" });
    const artifact = app.synth().getStackByName("acme-test-pipeline");
    expect(artifact.assumeRoleArn).toContain("cdk-hnb659fds-deploy-role-");
    expect(artifact.cloudFormationExecutionRoleArn).toContain("cdk-hnb659fds-cfn-exec-role-");
  });

  it("準備の役割は、アプリ専用の lookup の役割の引き受けと設定の読み取りだけ", () => {
    const prep = rolePolicyFor(built.template, "acme-test-prepare");
    expect(prep).toContain(`cdk-${QUALIFIER}-lookup-role-123456789012-us-west-2`);
    expect(prep).not.toContain("hnb659fds");
    expect(prep).not.toContain("deploy-role");
    expect(prep).not.toContain("file-publishing-role");
    expect(prep).toContain("ssm:GetParameter");
  });

  it("反映の役割は固定の名前で、決めた一覧の権限だけを持つ", () => {
    built.template.hasResourceProperties("AWS::IAM::Role", { RoleName: "acme-test-deploy-us-west-2" });
    const documents = JSON.parse(rolePolicyFor(built.template, "acme-test-deploy")) as Array<{
      Statement: Array<{ Effect: string; Action: string | string[]; Resource: unknown }>;
    }>;
    const statements = documents.flatMap((d) => d.Statement).filter((s) => s.Effect === "Allow");
    const actions = statements.flatMap((s) => [s.Action].flat());
    // CDK が付ける成果物とログの権限
    const own = actions.filter((a) => !/^(s3:(GetObject|GetBucket|List|Abort|DeleteObject|PutObject)|logs:|codebuild:(CreateReport|UpdateReport|BatchPut))/.test(a));
    expect(own.sort()).toEqual(
      [
        "sts:AssumeRole",
        "ssm:GetParameter",
        "codepipeline:GetPipelineExecution",
        "iam:ListAttachedRolePolicies",
        "iam:ListRolePolicies",
        "iam:GetRole",
        "iam:SimulatePrincipalPolicy",
        "iam:GetPolicy",
        "iam:GetPolicyVersion",
        // db-users を作り直す反映の前の検査（#4 の決定 6）
        "cloudformation:GetTemplate",
        "dynamodb:Scan",
      ].sort(),
    );
    const resourcesOf = (action: string) =>
      statements.filter((s) => [s.Action].flat().includes(action)).flatMap((s) => [s.Resource].flat());
    const text = (action: string) => JSON.stringify(resourcesOf(action));
    expect(resourcesOf("sts:AssumeRole")).toHaveLength(4);
    for (const kind of ["deploy", "file-publishing", "image-publishing", "cfn-exec"]) {
      expect(text("sts:AssumeRole")).toContain(`cdk-${QUALIFIER}-${kind}-role-123456789012-us-west-2`);
    }
    expect(resourcesOf("ssm:GetParameter")).toHaveLength(2);
    expect(text("ssm:GetParameter")).toContain("parameter/acme/test/settings");
    expect(text("ssm:GetParameter")).toContain("parameter/acme/test/launch-declared");
    expect(resourcesOf("codepipeline:GetPipelineExecution")).toHaveLength(1);
    expect(text("codepipeline:GetPipelineExecution")).toContain(":123456789012:acme-test-pipeline");
    expect(resourcesOf("iam:SimulatePrincipalPolicy")).toHaveLength(2);
    expect(text("iam:SimulatePrincipalPolicy")).toContain(`cdk-${QUALIFIER}-cfn-exec-role-`);
    expect(text("iam:SimulatePrincipalPolicy")).toContain(`cdk-${QUALIFIER}-deploy-role-`);
  });

  it("反映のアクションに、準備の変数と実行の ID を渡し、検査へ渡す値はプロジェクトが持つ", () => {
    const deploy = stages(built.template)[2]!.Actions[0]! as { Configuration: Record<string, unknown> };
    const configuration = JSON.stringify(deploy.Configuration);
    for (const part of [
      "#{Prepare.ASSEMBLY_DIGEST}",
      "#{Prepare.SETTINGS_VERSION}",
      "#{Prepare.SETTINGS_SHA256}",
      "#{codepipeline.PipelineExecutionId}",
    ]) {
      expect(configuration).toContain(part);
    }
    const project = Object.values(resources(built.template)).find(
      (r) => r.Type === "AWS::CodeBuild::Project" && r.Properties?.Name === "acme-test-deploy",
    );
    expect(JSON.stringify(project?.Properties?.Environment)).toContain("ND_GUARD_CONFIG");
  });

  it("反映の手順は、BuildSpec の上限の 25,600 文字に収まる", () => {
    expect(projectBuildSpec(built.template, "acme-test-deploy").length).toBeLessThan(25_600);
    // 接頭辞と環境の名前が、設定で書ける最も長いもの
    const longest = `${"a".repeat(20)}-${"b".repeat(10)}-app`;
    expect(specText(deployBuildSpec(longest, cdkCliVersion(), bundleDeployGuard())).length).toBeLessThan(25_600);
  });

  it("反映のプロジェクトの手順に合成が無い", () => {
    const spec = projectBuildSpec(built.template, "acme-test-deploy");
    expect(spec).not.toMatch(/synth/);
    expect(spec).toContain("cdk deploy --app cdk.out");
  });

  it("接続の名前が 32 文字を超える設定では、理由を示して合成を止める", () => {
    const long: Settings = { ...PIPELINE_SETTINGS, prefix: "acme-very-long-name1", environment: "staging01" };
    expect(() => build(long)).toThrow(/32 文字/);
  });

  it("pipeline が無い設定ではスタックを作れない", () => {
    const { pipeline: _p, ...noPipeline } = PIPELINE_SETTINGS;
    expect(() => build(noPipeline)).toThrow(/pipeline/);
  });
});

describe("prepareBuildSpec", () => {
  const spec = specText(prepareBuildSpec(PIPELINE_SETTINGS, "acme-test-app"));

  it("要約値を ASSEMBLY_DIGEST_SHELL で作り、変数として書き出す", () => {
    expect(spec).toContain(JSON.stringify(ASSEMBLY_DIGEST_SHELL).slice(1, -1));
    const parsed = JSON.parse(spec) as { env: { "exported-variables": string[] } };
    expect(parsed.env["exported-variables"]).toEqual(
      expect.arrayContaining(["COMMIT", "ASSEMBLY_DIGEST", "DIGEST_PREFIX", "STACKS", "BUILD_URL"]),
    );
  });

  it("SSM から設定を書き出し、アプリのスタックだけを合成し、保存した結果の差分を残す", () => {
    expect(spec).toContain("/acme/test/settings");
    expect(spec).toContain("ND_STACKS=app");
    expect(spec).toContain("cdk diff --app cdk.out --method=template acme-test-app");
    expect(spec).toContain("approval/diff.txt");
  });

  const commands = (JSON.parse(spec) as { phases: { build: { commands: string[] } } }).phases.build.commands;
  const indexOf = (part: string) => commands.findIndex((c) => c.includes(part));
  const CONTRACT = "npm run ndf-contract -- --summary infra/approval/ndf-contract.md";

  it("npm ci の後、フロントのビルドと合成の前に、出力先を作ってから契約を照合する", () => {
    const check = commands.indexOf(CONTRACT);
    expect(check).toBeGreaterThan(indexOf("npm ci"));
    expect(indexOf("mkdir -p infra/approval")).toBeGreaterThanOrEqual(0);
    expect(indexOf("mkdir -p infra/approval")).toBeLessThan(check);
    expect(check).toBeLessThan(indexOf("npm run build:web"));
    expect(check).toBeLessThan(indexOf("cdk synth"));
  });

  it("照合の失敗を打ち消さない（1 行そのままで、失敗しても続ける指定が無い）", () => {
    // 行の全体が一致するので、パイプ・|| ・; でつないだ行は見つからない
    expect(commands.filter((c) => c.includes("ndf-contract --"))).toEqual([CONTRACT]);
    expect(spec).not.toContain("on-failure");
  });

  it("版を先に読み、その版を指定して値を読み、版と SHA-256 を出力の変数にする", () => {
    const version = indexOf("--query Parameter.Version");
    const value = indexOf('--name "/acme/test/settings:$SETTINGS_VERSION"');
    expect(version).toBeGreaterThanOrEqual(0);
    expect(value).toBeGreaterThan(version);
    expect(commands[value]).toContain("--query Parameter.Value --output json");
    expect(indexOf("SETTINGS_SHA256=")).toBeGreaterThan(value);
    expect(indexOf("cdk synth")).toBeGreaterThan(indexOf("SETTINGS_SHA256="));
    expect(commands).toContain("export SETTINGS_VERSION SETTINGS_SHA256");
    const parsed = JSON.parse(spec) as { env: { "exported-variables": string[] } };
    expect(parsed.env["exported-variables"]).toEqual(expect.arrayContaining(["SETTINGS_VERSION", "SETTINGS_SHA256"]));
  });

  it("値の JSON の文字列を解いて改行を足さずに書き、書いた中身の SHA-256 を数える", () => {
    const line = commands[indexOf("SETTINGS_SHA256=")]!;
    const script = /node -e '([^']+)'/.exec(line)?.[1];
    const dir = mkdtempSync(join(tmpdir(), "nd-prepare-"));
    const raw = join(dir, "value.json");
    const out = join(dir, "settings.json");
    const value = '{\n  "prefix": "acme",\n  "note": "作り物"\n}';
    writeFileSync(raw, JSON.stringify(value));
    const sha = execFileSync(process.execPath, ["-e", script!, raw, out], { encoding: "utf8" });
    expect(readFileSync(out, "utf8")).toBe(value);
    expect(sha).toBe(createHash("sha256").update(value, "utf8").digest("hex"));
  });

  it("束ねる前に通し番号と dev の番号を取って渡し、取れなければ 0 と空（年月日の番号）で続ける", () => {
    const claim = indexOf("release-claim.ts");
    expect(claim).toBeGreaterThan(indexOf("npm ci"));
    expect(claim + 1).toBeLessThan(indexOf("npm run build:web"));
    const run = (node: string) =>
      execFileSync("bash", ["-c", `set -e; node() { ${node}; }; ${commands[claim]}; ${commands[claim + 1]}; command node -p '[process.env.RELEASE_SEQUENCE, process.env.ND_RELEASE_NUMBER].join()'`], { encoding: "utf8" }).trim();
    expect(run("printf 7,13.0.1-dev.2")).toBe("7,13.0.1-dev.2");
    expect(run("return 1")).toBe("0,");
    expect((JSON.parse(spec) as { env: { "exported-variables": string[] } }).env["exported-variables"]).toContain("RELEASE_SEQUENCE");
  });

  it("出力の成果物は cdk.out と approval だけ", () => {
    const parsed = JSON.parse(spec) as { artifacts: { files: string[] } };
    expect(parsed.artifacts.files).toEqual(["cdk.out/**/*", "approval/**/*"]);
  });
});

describe("deployBuildSpec", () => {
  const spec = specText(deployBuildSpec("acme-test-app", "2.1148.1", "Z3VhcmQ="));
  const commands = (JSON.parse(spec) as { phases: { build: { commands: string[] } } }).phases.build.commands;
  const indexOf = (part: string) => commands.findIndex((c) => c.includes(part));

  it("直前の検査 → 要約値の照合 → 反映 の順", () => {
    expect(commands[0]).toMatch(/^printf %s 'Z3VhcmQ=' \| base64 -d \| node -e .+ > \/tmp\/guard\.mjs$/);
    expect(commands[1]).toBe("node /tmp/guard.mjs cdk.out");
    expect(indexOf("ACTUAL_DIGEST=")).toBeGreaterThan(1);
    expect(indexOf("cdk deploy")).toBe(commands.length - 1);
    expect(spec).not.toContain("on-failure");
  });

  it("署名の前の待ちで直前の検査から時間がたったら、反映の前に検査をやり直し、通らなければ反映しない", () => {
    const run = (elapsed: number, node: string) =>
      spawnSync("bash", ["-c", `set -e; date() { echo 10000; }; node() { ${node}; }; GUARD_PASSED_AT=${10_000 - elapsed}; ${commands.at(-2)}; echo 反映`], { encoding: "utf8" }).stdout;
    expect(run(300, "echo 検査")).toBe("反映\n");
    expect(run(301, "echo 検査")).toBe("検査\n反映\n");
    expect(run(301, "return 1")).toBe("");
  });

  it("要約値を数え直して準備の変数と比べ、違えば exit 1、同じなら保存した合成の結果を反映する", () => {
    expect(spec).toContain(JSON.stringify(ASSEMBLY_DIGEST_SHELL).slice(1, -1));
    expect(spec).toContain("EXPECTED_DIGEST");
    expect(spec).toContain("exit 1");
    expect(spec).toContain("cdk deploy --app cdk.out --require-approval never --no-previous-parameters $APP");
    expect(spec).toContain("aws-cdk@2.1148.1");
  });

  // 前の値を引き継ぐと、専用の bootstrap へ切り替える前からあるスタックは、旧い版のパラメーターの名前を渡し、
  // 専用の実行のロールが読めずに反映が失敗する
  it("前の反映のパラメーターの値を引き継がず、検査したテンプレートの既定の値で反映する", () => {
    expect(commands.at(-1)).toContain("--no-previous-parameters");
  });

  it("検査と要約値の照合の後に応答キーの証明と配布物の署名を作り、空でないときだけアプリのスタックのパラメーターへ渡す", () => {
    expect(commands.at(-4)).toBe('RELEASE_CHANNEL_DEV="$(node /tmp/guard.mjs cdk.out release-manifest)"');
    expect(commands.at(-5)).toBe('RUNTIME_RELEASE="$(node /tmp/guard.mjs cdk.out runtime-release)"');
    expect(commands.at(-6)).toBe('RESPONSE_KEY_CHAIN="$(node /tmp/guard.mjs cdk.out response-key-chain)"');
    expect(indexOf("RESPONSE_KEY_CHAIN=")).toBeGreaterThan(indexOf("exit 1"));
    expect(indexOf("GUARD_PASSED_AT=")).toBe(2);
    const args = (chain: string, release = "", channel = "") =>
      execFileSync("bash", ["-c", `cdk() { printf '%s\\n' "$@"; }; ${commands.at(-3)}; ${commands.at(-1)}`], { encoding: "utf8", env: { ...process.env, RESPONSE_KEY_CHAIN: chain, RUNTIME_RELEASE: release, RELEASE_CHANNEL_DEV: channel } })
        .trim()
        .split("\n");
    expect(args("a.b-c,d_e").slice(-3)).toEqual(["acme-test-app", "--parameters", "acme-test-app:ResponseKeyChain=a.b-c,d_e"]);
    expect(args("a.b-c", "0.5.0,h.p.s", ",").slice(-2)).toEqual(["--parameters", "acme-test-app:RuntimeRelease=0.5.0,h.p.s"]);
    expect(args("a.b-c", "0.5.0,h.p.s", "1042,12.21.1-dev.3").slice(-4)).toEqual(["--parameters", "acme-test-app:ReleaseChannelDev=1042", "--parameters", "acme-test-app:ReleaseChannelDevRuntime=12.21.1-dev.3"]);
    expect(args("a.b-c", "0.5.0,h.p.s", "1042,").slice(-2)).toEqual(["--parameters", "acme-test-app:ReleaseChannelDev=1042"]);
    expect(args("").at(-1)).toBe("acme-test-app");
  });

  it("合成を含まない", () => {
    expect(spec).not.toMatch(/synth/);
  });
});

describe("bundleDeployGuard", () => {
  const code = () => brotliDecompressSync(Buffer.from(bundleDeployGuard(), "base64")).toString("utf8");

  it("束ねた結果の import は node: の組み込みだけで、同じ入力からは同じ文字列", () => {
    const imports = [...code().matchAll(/(?:from|import)\s*"([^"]+)"/g)].map((m) => m[1]!);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((i) => !i.startsWith("node:"))).toEqual([]);
    expect(bundleDeployGuard()).toBe(bundleDeployGuard());
  });

  it("束ねた検査は、指定が無ければ理由の 1 行を出して 1 で終わる", () => {
    const path = join(mkdtempSync(join(tmpdir(), "nd-guard-bundle-")), "guard.mjs");
    writeFileSync(path, code());
    const result = spawnSync(process.execPath, [path], { encoding: "utf8", env: {} });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe("反映しない: 合成の結果の置き場の指定が無い");
  });
});

describe("guardConfig", () => {
  it("作り物の設定から、検査へ渡す名前と ARN を作る", () => {
    const stack = new Stack(new App(), "S", { env: TEST_ENV });
    const config = guardConfig(stack, PIPELINE_SETTINGS, "acme-test-app");
    expect(JSON.parse(JSON.stringify(stack.resolve(config.appStack)))).toBe("acme-test-app");
    expect({ ...config, partition: "aws", appArns: undefined }).toMatchObject({ ...GUARD, appArns: undefined });
  });

  it("アプリ専用の役割・アセットのバケット・管理ポリシーの ARN は、スタックのパーティションで組み立てる", () => {
    const stack = new Stack(new App(), "S", { env: TEST_ENV });
    const { appArns } = guardConfig(stack, PIPELINE_SETTINGS, "acme-test-app");
    // パーティションの token を含む Fn::Join を、1 つの文字列に戻して照らす
    const flat = (value: unknown): string => {
      if (typeof value === "string") return value;
      const node = value as { Ref?: string; "Fn::Join"?: [string, unknown[]] };
      if (node.Ref) return `<${node.Ref}>`;
      const [separator, parts] = node["Fn::Join"]!;
      return parts.map(flat).join(separator);
    };
    const inStack = (arn: string) => arn.replace(/^arn:aws:/, "arn:<AWS::Partition>:");
    expect(Object.fromEntries(Object.entries(appArns).map(([key, arn]) => [key, flat(stack.resolve(arn))]))).toEqual(
      Object.fromEntries(Object.entries(GUARD.appArns).map(([key, arn]) => [key, inStack(arn)])),
    );
  });
});

describe("cdkCliVersion", () => {
  it("最上位の package.json の aws-cdk の版を返す", () => {
    const root = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      devDependencies: Record<string, string>;
    };
    expect(cdkCliVersion()).toBe(root.devDependencies["aws-cdk"]);
    expect(cdkCliVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("PipelineStack の準備と反映のプロジェクトとその権限", () => {
  let built: Built;
  beforeAll(() => {
    built = build(PIPELINE_SETTINGS);
  });

  // 名前を固定した資源は、論理 ID が変わると置き換えになって反映が失敗する
  it("プロジェクトと役割と方針の論理 ID", () => {
    const ids = Object.entries(resources(built.template))
      .filter(([id, r]) => /^(Prepare|DeployProject)/.test(id) && /^AWS::(CodeBuild|IAM)::/.test(r.Type))
      .map(([id]) => id);
    expect(ids.sort()).toEqual([
      "DeployProject1CF7CB79",
      "DeployProjectRole0C7F6EB1",
      "DeployProjectRoleDefaultPolicyB3525A14",
      "PrepareProjectCCCEB6FC",
      "PrepareProjectRoleD85ED828",
      "PrepareProjectRoleDefaultPolicy9F6A3CC8",
    ]);
  });

  const properties = (id: string) => resources(built.template)[id]!.Properties!;
  const environment = { ComputeType: "BUILD_GENERAL1_SMALL", Image: "aws/codebuild/standard:7.0", PrivilegedMode: false };
  const buildSpecOf = (id: string) => (properties(id).Source as { BuildSpec: string }).BuildSpec;

  it("準備のプロジェクトの名前・環境・時間の上限・手順・役割", () => {
    const project = properties("PrepareProjectCCCEB6FC");
    expect(project).toMatchObject({
      Name: "acme-test-prepare",
      TimeoutInMinutes: 30,
      Environment: environment,
      ServiceRole: { "Fn::GetAtt": ["PrepareProjectRoleD85ED828", "Arn"] },
    });
    // 渡すのは、Release Manifest の通し番号を取る置き場の引き方だけ
    expect((project.Environment as { EnvironmentVariables: Array<{ Name: string }> }).EnvironmentVariables.map((v) => v.Name)).toEqual(["ND_RELEASE_CLAIM"]);
    expect(buildSpecOf("PrepareProjectCCCEB6FC")).toBe(specText(prepareBuildSpec(PIPELINE_SETTINGS, "acme-test-app")));
  });

  it("反映のプロジェクトの名前・環境・時間の上限・手順・役割と、検査へ渡す値", () => {
    const project = properties("DeployProject1CF7CB79");
    const stack = new Stack(new App(), "acme-test-pipeline", { env: TEST_ENV });
    const guard = guardConfig(stack, PIPELINE_SETTINGS, "acme-test-app");
    expect(project).toMatchObject({
      Name: "acme-test-deploy",
      TimeoutInMinutes: 190,
      Environment: environment,
      ServiceRole: { "Fn::GetAtt": ["DeployProjectRole0C7F6EB1", "Arn"] },
    });
    expect((project.Environment as { EnvironmentVariables: unknown }).EnvironmentVariables).toEqual([
      { Name: "ND_GUARD_CONFIG", Type: "PLAINTEXT", Value: stack.resolve(stack.toJsonString(guard)) as unknown },
    ]);
    expect(buildSpecOf("DeployProject1CF7CB79")).toBe(
      specText(deployBuildSpec("acme-test-app", cdkCliVersion(), bundleDeployGuard())),
    );
    expect(properties("DeployProjectRole0C7F6EB1")).toMatchObject({
      RoleName: "acme-test-deploy-us-west-2",
      AssumeRolePolicyDocument: {
        Statement: [{ Action: "sts:AssumeRole", Effect: "Allow", Principal: { Service: "codebuild.amazonaws.com" } }],
      },
    });
  });

  // CDK が付けるログ・レポート・成果物の権限を除いた、スタックが書いた文を順のまま返す
  const ownStatements = (policyId: string) => {
    const { Statement } = properties(policyId).PolicyDocument as { Statement: Array<{ Action: string | string[] }> };
    return Statement.filter((s) => ![s.Action].flat().some((a) => /^(logs|codebuild|s3):/.test(a)));
  };
  const arn = (rest: string) => ({ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:${rest}`]] });
  const iam = (rest: string) => arn(`iam::123456789012:${rest}`);
  const role = (kind: string) => iam(`role/cdk-${QUALIFIER}-${kind}-role-123456789012-us-west-2`);
  const allow = (Action: string | string[], Resource: unknown) => ({ Action, Effect: "Allow", Resource });

  it("準備の役割に書いた権限の文", () => {
    expect(ownStatements("PrepareProjectRoleDefaultPolicy9F6A3CC8")).toEqual([
      allow("ssm:GetParameter", {
        "Fn::Join": [
          "",
          ["arn:", { Ref: "AWS::Partition" }, ":ssm:us-west-2:123456789012:parameter", { Ref: "SettingsParameter5C8DE5DF" }],
        ],
      }),
      allow("sts:AssumeRole", role("lookup")),
    ]);
  });

  // CDK が付ける成果物の置き場の権限と見分けるため、フロントの配信のバケットを指す文だけを返す
  const releaseStatements = (policyId: string) =>
    (properties(policyId).PolicyDocument as { Statement: Array<{ Resource: unknown }> }).Statement.filter((s) => JSON.stringify(s.Resource).includes("webbucket"));
  const webBucket = (path = "") => arn(`s3:::acme-test-app-webbucket*${path}`);
  // 同じ名前が無いときだけ書ける。条件を付けない書き込みは拒む
  const createOnly = (path: string) => ({ ...allow("s3:PutObject", webBucket(path)), Condition: { Null: { "s3:if-none-match": "false" } } });

  it("準備は通し番号を取った印だけを、反映は Release Manifest だけを、新しく置ける", () => {
    expect(releaseStatements("PrepareProjectRoleDefaultPolicy9F6A3CC8")).toEqual([
      { ...allow("s3:ListBucket", webBucket()), Condition: { StringEquals: { "s3:prefix": "releases/claims/" } } },
      allow("s3:GetObject", webBucket("/releases/claims/*")),
      createOnly("/releases/claims/*"),
    ]);
    const deploy = Object.keys(resources(built.template)).find((id) => id.startsWith("DeployProjectRoleDefaultPolicy"))!;
    expect(releaseStatements(deploy)).toEqual([allow("s3:GetObject", webBucket("/releases/*")), createOnly("/releases/*.jws")]);
  });

  it("反映の役割に書いた権限の文", () => {
    expect(ownStatements("DeployProjectRoleDefaultPolicyB3525A14")).toEqual([
      allow("sts:AssumeRole", ["deploy", "file-publishing", "image-publishing", "cfn-exec"].map(role)),
      allow(
        "ssm:GetParameter",
        ["settings", "launch-declared"].map((name) => arn(`ssm:us-west-2:123456789012:parameter/acme/test/${name}`)),
      ),
      allow("codepipeline:GetPipelineExecution", arn("codepipeline:us-west-2:123456789012:acme-test-pipeline")),
      allow(
        ["iam:ListAttachedRolePolicies", "iam:ListRolePolicies", "iam:GetRole", "iam:SimulatePrincipalPolicy"],
        [role("cfn-exec"), role("deploy")],
      ),
      allow(
        ["iam:GetPolicy", "iam:GetPolicyVersion"],
        [iam("policy/acme-test-app-cfn-exec"), iam("policy/acme-test-app-cfn-exec-local"), iam("policy/acme-test-app-boundary")],
      ),
      // db-users を作り直す反映の前の検査（#4 の決定 6）。反映済みのテンプレートと、db-users の行の数を読む
      allow("cloudformation:GetTemplate", arn("cloudformation:us-west-2:123456789012:stack/acme-test-app/*")),
      // 反映済みの名前の表を数えるので、この設置の名前の頭の表と、件数だけの Scan に絞り、索引は拒む（#367 #595）
      {
        ...allow("dynamodb:Scan", arn("dynamodb:us-west-2:123456789012:table/acme-test-*")),
        Condition: { StringEquals: { "dynamodb:Select": "COUNT" } },
      },
      { ...allow("dynamodb:Scan", arn("dynamodb:us-west-2:123456789012:table/acme-test-*/index/*")), Effect: "Deny" },
    ]);
  });
});

describe("セッションのイメージの段（#1263）", () => {
  const REPOSITORY = "public.ecr.aws/example/nd-session";
  let built: Built;
  beforeAll(() => {
    built = build({ ...PIPELINE_SETTINGS, pipeline: { ...PIPELINE_SETTINGS.pipeline!, session_image: { repository: REPOSITORY } } });
  });
  const project = (name: string) => Object.values(resources(built.template)).find((r) => r.Type === "AWS::CodeBuild::Project" && r.Properties?.Name === name)?.Properties ?? {};

  it("置き場が無い設定では段を作らず、準備に置いたイメージを渡さない", () => {
    const plain = build(PIPELINE_SETTINGS);
    expect(stages(plain.template).map((x) => x.Name)).toEqual(["Source", "Prepare", "Deploy"]);
    expect(projectBuildSpec(plain.template, "acme-test-prepare")).not.toContain("session-image.ts");
  });

  it("取る段と準備の間に、組み立てが要るかを見る段と組み立てる段を置き、arm64 と x86_64 を並べて組み立ててから、2 つをまとめる", () => {
    const s = stages(built.template);
    expect(s.map((x) => x.Name)).toEqual(["Source", "SessionImageCheck", "SessionImage", "Prepare", "Deploy", "SessionImagePrune"]);
    const actions = s[2]!.Actions.map((a) => [a.Name, a.RunOrder, (a.Configuration as { ProjectName: unknown }).ProjectName]);
    expect(actions).toEqual([
      ["Build-arm64", 1, { Ref: expect.stringMatching(/^SessionImageArm64Project/) }],
      ["Build-amd64", 1, { Ref: expect.stringMatching(/^SessionImageAmd64Project/) }],
      ["Publish", 2, { Ref: expect.stringMatching(/^SessionImagePublishProject/) }],
    ]);
    expect(s[2]!.Actions.every((a) => JSON.stringify(a.InputArtifacts) === JSON.stringify([{ Name: "Source" }]))).toBe(true);
  });

  it("CPU ごとの組み立ては、その CPU の環境で docker を使い、置き場の名前を環境変数で受けて手順のスクリプトを打つ", () => {
    for (const [arch, type, image] of [
      ["arm64", "ARM_CONTAINER", "aws/codebuild/amazonlinux-aarch64-standard:3.0"],
      ["amd64", "LINUX_CONTAINER", "aws/codebuild/standard:7.0"],
    ] as const) {
      const p = project(`acme-test-image-${arch}`);
      expect(p.Environment).toMatchObject({ Type: type, Image: image, PrivilegedMode: true, EnvironmentVariables: [{ Name: "SESSION_IMAGE_REPOSITORY", Value: REPOSITORY, Type: "PLAINTEXT" }] });
      const spec = projectBuildSpec(built.template, `acme-test-image-${arch}`);
      expect(spec).toContain(`node apps/nd-runtime/scripts/session-image.ts build \\"$SESSION_IMAGE_REPOSITORY\\" ${arch}`);
      expect(spec).toContain("aws ecr-public get-login-password --region us-east-1 | docker login --username AWS --password-stdin public.ecr.aws");
      expect(spec).not.toContain(REPOSITORY);
    }
  });

  it("準備が、置き場にある今のイメージの名前を自分で読んでから、nd ランタイムを束ねる。段を飛ばしても、前のイメージを指す（#3523）", () => {
    const spec = JSON.parse(projectBuildSpec(built.template, "acme-test-prepare")) as { env: { "exported-variables": string[] }; phases: { build: { commands: string[] } } };
    expect(spec.env["exported-variables"]).toContain("ND_SESSION_IMAGE");
    const { commands } = spec.phases.build;
    const read = commands.indexOf('ND_SESSION_IMAGE="$(node apps/nd-runtime/scripts/session-image.ts resolve "$SESSION_IMAGE_REPOSITORY")"');
    expect(read).toBeGreaterThan(-1);
    expect(commands[read + 1]).toBe("export ND_SESSION_IMAGE");
    expect(commands.indexOf("npm run build:web")).toBeGreaterThan(read + 1);
    expect(rolePolicyFor(built.template, "acme-test-prepare")).toContain('"Action":"ecr-public:DescribeImages"');
  });

  it("組み立てが要ると出たときだけ、組み立てる段と片付ける段に入る。要らなければ段ごと飛ばす（#3523）", () => {
    const spec = projectBuildSpec(built.template, "acme-test-image-check");
    expect(JSON.parse(spec)).toMatchObject({ env: { "exported-variables": ["IMAGE_BUILD_NEEDED"] } });
    expect(spec).toContain('IMAGE_BUILD_NEEDED=\\"$(node apps/nd-runtime/scripts/session-image.ts check \\"$SESSION_IMAGE_REPOSITORY\\")\\"');
    const conditioned = stages(built.template).filter((x) => x.BeforeEntry !== undefined);
    expect(conditioned.map((x) => x.Name)).toEqual(["SessionImage", "SessionImagePrune"]);
    for (const { BeforeEntry } of conditioned)
      expect(BeforeEntry).toEqual({
        Conditions: [
          {
            Result: "SKIP",
            Rules: [
              expect.objectContaining({
                RuleTypeId: expect.objectContaining({ Provider: "VariableCheck" }),
                Configuration: { Variable: "#{SessionImageCheck.IMAGE_BUILD_NEEDED}", Value: "true", Operator: "EQ" },
              }),
            ],
          },
        ],
      });
    const gate = Object.values(resources(built.template)).find((r) => r.Properties?.FunctionName === "acme-test-pipeline-gate");
    expect(gate?.Properties?.Environment).toMatchObject({ Variables: { GATE_STAGE: "SessionImageCheck" } });
  });

  it("反映の後の段で、反映した nd ランタイムに書いたイメージの名前を渡して、古いイメージを消す（#2028）", () => {
    const [prune, ...others] = stages(built.template).at(-1)!.Actions;
    expect(others).toEqual([]);
    const configuration = prune!.Configuration as { ProjectName: unknown; EnvironmentVariables: string };
    expect(configuration.ProjectName).toEqual({ Ref: expect.stringMatching(/^SessionImagePruneProject/) });
    expect(JSON.parse(configuration.EnvironmentVariables)).toEqual([{ name: "ND_SESSION_IMAGE", type: "PLAINTEXT", value: "#{Prepare.ND_SESSION_IMAGE}" }]);
    expect(projectBuildSpec(built.template, "acme-test-image-prune")).toContain('node apps/nd-runtime/scripts/session-image.ts prune \\"$SESSION_IMAGE_REPOSITORY\\" \\"$ND_SESSION_IMAGE\\"');
  });

  it("古いイメージを消す段だけが、失敗したら 1 回だけ自動でやり直す（#3306）", () => {
    const onFailure = Object.fromEntries(stages(built.template).map((x) => [x.Name, x.OnFailure]));
    expect(onFailure).toEqual({
      Source: undefined,
      SessionImageCheck: undefined,
      SessionImage: undefined,
      Prepare: undefined,
      Deploy: undefined,
      SessionImagePrune: expect.objectContaining({ Result: "RETRY", RetryConfiguration: { RetryMode: "FAILED_ACTIONS" } }),
    });
  });

  it("イメージの段の役割は、ECR Public の認証と、設定の置き場 1 つを読むことと、置く（組み立てとまとめ）か消す（片付け）ことだけを持つ", () => {
    const PUSH = ["ecr-public:DescribeImages", "ecr-public:BatchCheckLayerAvailability", "ecr-public:InitiateLayerUpload", "ecr-public:UploadLayerPart", "ecr-public:CompleteLayerUpload", "ecr-public:PutImage"];
    for (const [step, actions] of [
      ["arm64", PUSH],
      ["amd64", PUSH],
      ["publish", PUSH],
      ["prune", ["ecr-public:DescribeImages", "ecr-public:BatchDeleteImage"]],
    ] as const) {
      const statements = (JSON.parse(rolePolicyFor(built.template, `acme-test-image-${step}`)) as { Statement: { Action: string | string[]; Resource: unknown; Condition?: unknown }[] }[]).flatMap((d) => d.Statement);
      const own = statements.filter((st) => [st.Action].flat().some((a) => a.startsWith("ecr-public:") || a.startsWith("sts:")));
      expect(own).toEqual([
        { Action: ["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"], Effect: "Allow", Resource: "*" },
        expect.objectContaining({
          Action: actions,
          Resource: { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":ecr-public::123456789012:repository/nd-session"]] },
        }),
      ]);
    }
  });

  it("名前を持つ資源はすべて <prefix>-<environment>- で始まり、時間で費用が掛かる資源を足さない", () => {
    expect(nameViolations(built.template, PIPELINE_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(built.template)).toEqual([]);
  });
});

describe("Docker Hub の認証情報（#2217）", () => {
  const SECRET = "example/dockerhub";
  const PROJECTS = ["prepare", "image-arm64", "image-amd64", "image-publish", "image-prune", "deploy"].map((name) => `acme-test-${name}`);
  const READERS = ["acme-test-prepare", "acme-test-image-arm64", "acme-test-image-amd64"];
  const withSecret = (dockerhub_secret?: string) =>
    build({ ...PIPELINE_SETTINGS, pipeline: { ...PIPELINE_SETTINGS.pipeline!, session_image: { repository: "public.ecr.aws/example/nd-session" }, ...(dockerhub_secret === undefined ? {} : { dockerhub_secret }) } }).template;
  const commands = (template: Template, name: string) => (JSON.parse(projectBuildSpec(template, name)) as { phases: { build: { commands: string[] } } }).phases.build.commands;
  let plain: Template;
  let signedIn: Template;
  beforeAll(() => {
    plain = withSecret();
    signedIn = withSecret(SECRET);
  });

  it("キーが無い設定では、秘密を読む権限も、環境変数も、ログインの手順も足さない", () => {
    expect(JSON.stringify(plain.toJSON())).not.toMatch(/dockerhub|secretsmanager|SECRETS_MANAGER/i);
    expect(commands(plain, "acme-test-image-arm64")).toHaveLength(2);
  });

  it("準備と CPU ごとの組み立てだけが、その秘密 1 つだけを読める。まとめと反映は読めない", () => {
    for (const name of PROJECTS) {
      const statements = (JSON.parse(rolePolicyFor(signedIn, name)) as { Statement: { Action: string | string[]; Resource: unknown }[] }[]).flatMap((d) => d.Statement);
      const reads = statements.filter((st) => [st.Action].flat().some((a) => a.startsWith("secretsmanager:") || a === "*"));
      expect(reads, name).toEqual(
        READERS.includes(name)
          ? [{ Action: "secretsmanager:GetSecretValue", Effect: "Allow", Resource: { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:secretsmanager:us-west-2:123456789012:secret:${SECRET}-??????`]] } }]
          : [],
      );
    }
  });

  it("名前と token は、CodeBuild が実行のときに秘密から読む環境変数で、同じ所にだけ渡す", () => {
    for (const name of PROJECTS) {
      const project = Object.values(resources(signedIn)).find((r) => r.Type === "AWS::CodeBuild::Project" && r.Properties?.Name === name);
      const variables = ((project?.Properties?.Environment as { EnvironmentVariables?: { Name: string }[] }).EnvironmentVariables ?? []).filter((v) => v.Name.startsWith("DOCKERHUB_"));
      expect(variables, name).toEqual(
        READERS.includes(name)
          ? [
              { Name: "DOCKERHUB_USERNAME", Type: "SECRETS_MANAGER", Value: `${SECRET}:username` },
              { Name: "DOCKERHUB_TOKEN", Type: "SECRETS_MANAGER", Value: `${SECRET}:token` },
            ]
          : [],
      );
    }
  });

  it("組み立ての前に docker login し、token は標準入力だけで渡して、引数にも記録にも出さない", () => {
    for (const arch of ["arm64", "amd64"]) {
      const all = commands(signedIn, `acme-test-image-${arch}`);
      const at = all.findIndex((c) => c.includes("DOCKERHUB_TOKEN"));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(all.findIndex((c) => c.includes("session-image.ts build")));
      // 作り物の docker で手順をそのまま打ち、受けた引数と標準入力を見る
      const dir = mkdtempSync(join(tmpdir(), "nd-dockerhub-login-"));
      writeFileSync(join(dir, "docker"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$OUT/args"\ncat > "$OUT/stdin"\n', { mode: 0o755 });
      const run = spawnSync("bash", ["-c", all[at]!], {
        encoding: "utf8",
        env: { PATH: `${dir}:${process.env["PATH"]}`, OUT: dir, DOCKERHUB_USERNAME: "example-user", DOCKERHUB_TOKEN: "example-token" },
      });
      expect(run).toMatchObject({ status: 0, stdout: "", stderr: "" });
      expect(readFileSync(join(dir, "stdin"), "utf8")).toBe("example-token");
      expect(readFileSync(join(dir, "args"), "utf8").trim().split("\n")).toEqual(["login", "--username", "example-user", "--password-stdin"]);
    }
    for (const name of PROJECTS) if (!name.includes("image-a")) expect(projectBuildSpec(signedIn, name), name).not.toContain("DOCKERHUB");
    for (const name of PROJECTS) expect(projectBuildSpec(signedIn, name), name).not.toContain(SECRET);
  });

  it("反映の段が読める、この設置の秘密の頭の下の名前では、理由を示して合成を止める", () => {
    expect(() => withSecret("acme/test/dockerhub")).toThrow(/pipeline\.dockerhub_secret は <prefix>\/<environment>\/ の外の名前にする/);
  });
});
