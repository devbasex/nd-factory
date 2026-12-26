import type { Settings } from "@nd-factory/contracts/settings";
import type { CfnResource} from "aws-cdk-lib";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { BuildSpec, PipelineProject } from "aws-cdk-lib/aws-codebuild";
import { Code, Function as LambdaFunction, Runtime } from "aws-cdk-lib/aws-lambda";
import { CfnLogGroup } from "aws-cdk-lib/aws-logs";
import { describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import { addLogGroups } from "../lib/log-groups.ts";
import { PipelineStack } from "../lib/pipeline-stack.ts";
import { BASE_SETTINGS, logRetentionViolations, newApp, PIPELINE_SETTINGS, resources, TEST_ENV, tempNdRuntimeBundle, tempWebDist, withClientId } from "./support.ts";

// すべてのロググループに保持の期限があること（#2710）。CDK が足す関数（フロントの配置・証明書・既定の SG）も数える

// 関数と CodeBuild をすべて作る設定
const FULL: Settings = {
  ...PIPELINE_SETTINGS,
  login: { ...withClientId(BASE_SETTINGS).login, github: { client_id: "acme-github-client", signing_keys: ["a"], active_signing_key: "a" } },
  cloud_federation: { signing_keys: ["k1"], active_signing_key: "k1" },
  domain: { name: "nd.example.com", hosted_zone_id: "Z0123456789EXAMPLE" },
  pipeline: { ...PIPELINE_SETTINGS.pipeline!, session_image: { repository: "public.ecr.aws/example/nd-session" } },
};

const groupNames = (template: Template) => Object.values(resources(template)).flatMap((r) => (r.Type === "AWS::Logs::LogGroup" ? [r.Properties?.["LogGroupName"]] : []));

describe("ロググループの保持の期限", () => {
  it("アプリのスタックの関数は、どれも期限のあるロググループへ書く", () => {
    const template = Template.fromStack(new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: FULL, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() }));
    expect(logRetentionViolations(template)).toEqual([]);
    expect(groupNames(template)).toEqual(expect.arrayContaining(["acme-test-api-fn", "acme-test-row-migrate"]));
  });

  it("反映のパイプラインのスタックの関数と CodeBuild は、どれも期限のあるロググループへ書く", () => {
    const template = Template.fromStack(new PipelineStack(newApp(), "acme-test-pipeline", { env: TEST_ENV, settings: FULL, appStackName: "acme-test-app" }));
    expect(logRetentionViolations(template)).toEqual([]);
    expect(groupNames(template)).toEqual(expect.arrayContaining(["acme-test-prepare", "acme-test-deploy", "acme-test-image-arm64", "acme-test-pipeline-stalled"]));
  });
});

describe("期限の検査", () => {
  const added = (add: (stack: Stack) => void) => {
    const stack = new Stack(newApp(), "acme-test-app", { env: TEST_ENV });
    addLogGroups(stack);
    add(stack);
    return logRetentionViolations(Template.fromStack(stack));
  };
  const fn = (stack: Stack) => new LambdaFunction(stack, "Bad", { runtime: Runtime.NODEJS_24_X, handler: "index.handler", code: Code.fromInline("exports.handler = async () => {};") });

  it.each<[string, (stack: Stack) => unknown]>([
    ["期限の無いロググループ", (stack) => new CfnLogGroup(stack, "Bad")],
    ["ログの行き先の無い関数", fn],
    ["ログの行き先の無い CodeBuild", (stack) => new PipelineProject(stack, "Bad", { buildSpec: BuildSpec.fromObject({ version: "0.2" }) })],
    ["行き先が、期限の無いロググループの関数", (stack) => {
      const group = new CfnLogGroup(stack, "Group");
      (fn(stack).node.defaultChild as CfnResource).addPropertyOverride("LoggingConfig", { LogGroup: group.ref });
    }],
  ])("%sを足すと当たる", (_name, add) => {
    expect(added(add).join()).toMatch(/Bad/);
  });
});
