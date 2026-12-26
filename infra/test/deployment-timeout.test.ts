import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { BucketDeployment, Source } from "aws-cdk-lib/aws-s3-deployment";
import { describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import { limitDeploymentWait } from "../lib/deployment-timeout.ts";
import { newApp, PIPELINE_SETTINGS, resources, TEST_ENV, tempNdRuntimeBundle, tempWebDist } from "./support.ts";

// 配布物を置く処理の返事を CloudFormation が待つ上限（docs/nd-factory/detail/app-stack.md の「配布物を置く処理の返事を待つ上限」。#2764）

const MAX_WAIT_SECONDS = 20 * 60;

// 配布物を置く処理ごとの、待つ上限と、置く関数の期限（秒）
function deploymentWaits(template: Template) {
  const all = resources(template);
  return Object.entries(all).flatMap(([id, r]) => {
    if (r.Type !== "Custom::CDKBucketDeployment") return [];
    const [handlerId] = (r.Properties?.["ServiceToken"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"];
    return [{ id, wait: Number(r.Properties?.["ServiceTimeout"]), handler: Number(all[handlerId]?.Properties?.["Timeout"]) }];
  });
}

// 上限が無いか、範囲から外れた処理の論理 ID。上限か期限が読めない（NaN）ときも外れに数える
const violations = (template: Template) => deploymentWaits(template).flatMap(({ id, wait, handler }) => (wait > handler && wait <= MAX_WAIT_SECONDS ? [] : [id]));

const deploy = (stack: Stack, id: string) => new BucketDeployment(stack, id, { sources: [Source.data("a.txt", "a")], destinationBucket: new Bucket(stack, `${id}Bucket`) });

describe("配布物を置く処理の返事を待つ上限", () => {
  it("アプリのスタックのどの処理も、置く関数の期限より長く、20 分を超えない", () => {
    const template = Template.fromStack(new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: PIPELINE_SETTINGS, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() }));
    const ids = deploymentWaits(template).map((d) => d.id).join();
    for (const name of ["WebDeployment", "NdRuntimeDeployment", "ResponseChainDeployment"]) expect(ids).toContain(name);
    expect(violations(template)).toEqual([]);
  });

  it("上限の無い処理を足すと、検査に当たる", () => {
    const stack = new Stack(newApp(), "acme-test-app", { env: TEST_ENV });
    deploy(stack, "Good");
    limitDeploymentWait(stack);
    deploy(stack, "Bad");
    expect(violations(Template.fromStack(stack))).toEqual([expect.stringMatching(/^Bad/)]);
  });
});
