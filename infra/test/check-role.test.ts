import { secretContextOf, secretHolderId } from "@nd-factory/contracts/rows/secrets";
import type { Settings } from "@nd-factory/contracts/settings";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { CHECK_SECRETS } from "../lib/check-role.ts";
import { PipelineStack } from "../lib/pipeline-stack.ts";
import { PIPELINE_SETTINGS, TEST_ENV, nameViolations, resources, untaggedResources } from "./support.ts";

const UUID = "01890000-0000-7000-8000-000000000001";
const SUBJECT = `team_${UUID}:prj_${UUID}`;
const SETTINGS: Settings = {
  ...PIPELINE_SETTINGS,
  pipeline: { ...PIPELINE_SETTINGS.pipeline!, check_role: { issuer_url: "https://api.example.com/oidc/cloud", subject: SUBJECT } },
};

function build(settings: Settings) {
  const stack = new PipelineStack(new App(), "acme-test-pipeline", { env: TEST_ENV, settings, appStackName: "acme-test-app" });
  return { stack, template: Template.fromStack(stack) };
}

type Statement = { Action: string | string[]; Effect: string; Resource: unknown; Condition?: { StringEquals: Record<string, string | string[]> } };

describe("確かめのロール", () => {
  const { stack, template } = build(SETTINGS);
  const all = Object.entries(resources(template));
  const [roleId, role] = all.find(([, r]) => r.Type === "AWS::IAM::Role" && r.Properties?.RoleName === "acme-test-check")!;
  const policies = all.filter(([, r]) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${roleId}"`));
  const statements = policies.flatMap(([, r]) => (r.Properties?.PolicyDocument as { Statement: Statement[] }).Statement);

  it("設定に check_role が無ければ、ロールも ID プロバイダも作らない", () => {
    const plain = build(PIPELINE_SETTINGS).template;
    plain.resourceCountIs("AWS::IAM::OIDCProvider", 0);
    expect(Object.values(resources(plain)).filter((r) => r.Properties?.RoleName === "acme-test-check")).toEqual([]);
  });

  it("発行者・対象者・sub がすべて一致する証明だけが引き受けられる", () => {
    const [providerId] = all.find(([, r]) => r.Type === "AWS::IAM::OIDCProvider")!;
    template.hasResourceProperties("AWS::IAM::OIDCProvider", { Url: "https://api.example.com/oidc/cloud", ClientIdList: ["sts.amazonaws.com"] });
    expect((role.Properties?.AssumeRolePolicyDocument as { Statement: unknown }).Statement).toEqual([
      {
        Action: "sts:AssumeRoleWithWebIdentity",
        Effect: "Allow",
        Principal: { Federated: { Ref: providerId } },
        Condition: { StringEquals: { "api.example.com/oidc/cloud:aud": "sts.amazonaws.com", "api.example.com/oidc/cloud:sub": SUBJECT } },
      },
    ]);
  });

  it("権限は、パイプラインの状態・準備と反映の記録・鍵の ID の読み取りと、確かめ専用の行の暗号化と復号だけ", () => {
    const arn = (rest: string) => ({ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:${rest}`]] });
    expect(role.Properties).not.toHaveProperty("ManagedPolicyArns");
    expect(role.Properties).not.toHaveProperty("Policies");
    expect(statements).toEqual([
      {
        Action: ["codepipeline:GetPipelineState", "codepipeline:ListActionExecutions", "codepipeline:ListPipelineExecutions"],
        Effect: "Allow",
        Resource: arn("codepipeline:us-west-2:123456789012:acme-test-pipeline"),
      },
      {
        Action: "logs:FilterLogEvents",
        Effect: "Allow",
        Resource: ["prepare", "deploy"].map((name) => arn(`logs:us-west-2:123456789012:log-group:/aws/codebuild/acme-test-${name}:*`)),
      },
      { Action: "cloudformation:ListStackResources", Effect: "Allow", Resource: arn("cloudformation:us-west-2:123456789012:stack/acme-test-app/*") },
      {
        Action: ["kms:Encrypt", "kms:Decrypt"],
        Effect: "Allow",
        Resource: arn("kms:us-west-2:123456789012:key/*"),
        Condition: {
          StringEquals: {
            "aws:ResourceTag/app-prefix": "acme",
            "aws:ResourceTag/app-env": "test",
            "kms:EncryptionContext:purpose": "secret",
            "kms:EncryptionContext:holder_id": "check",
            "kms:EncryptionContext:secret_id": ["row-a", "row-b"],
          },
        },
      },
    ]);
  });

  it("アプリと同じ作りの文脈で確かめの行は通り、利用者のシークレットの文脈は通らない", () => {
    const condition = statements.find((s) => [s.Action].flat().includes("kms:Decrypt"))!.Condition!.StringEquals;
    const allows = (context: Record<string, string>) =>
      Object.entries(condition)
        .filter(([key]) => key.startsWith("kms:EncryptionContext:"))
        .every(([key, value]) => [value].flat().includes(context[key.replace("kms:EncryptionContext:", "")] ?? ""));
    expect(CHECK_SECRETS.map((row) => allows(secretContextOf(row)))).toEqual([true, true]);
    expect(allows(secretContextOf({ holder_id: `usr_${UUID}`, secret_id: `sec_${UUID}` }))).toBe(false);
    // 利用者の置き場には、確かめの行の置き場の ID を登録できない
    expect(secretHolderId.safeParse(CHECK_SECRETS[0].holder_id).success).toBe(false);
  });

  it("名前は設置の頭で始まり、タグが付く", () => {
    expect(nameViolations(template, SETTINGS)).toEqual([]);
    expect(untaggedResources(stack, SETTINGS)).toEqual([]);
  });
});
