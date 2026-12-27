import { CfnResource, Duration, type Stack } from "aws-cdk-lib";

// 配布物を置く処理の返事を CloudFormation が待つ上限。値の理由は docs/nd-factory/detail/app-stack.md の「配布物を置く処理の返事を待つ上限」
const DEPLOYMENT_WAIT = Duration.minutes(16);

// 配布物を置く処理（BucketDeployment）のすべてに、待つ上限を付ける。BucketDeployment は上限を受け取らないので、
// 作られたカスタムリソースに書き足す。後から足した処理も漏らさないよう、スタックの資源を作り終えた後に呼ぶ
export function limitDeploymentWait(stack: Stack): void {
  for (const c of stack.node.findAll()) {
    if (CfnResource.isCfnResource(c) && c.cfnResourceType === "Custom::CDKBucketDeployment") {
      // CDK の CustomResource の serviceTimeout と同じく、秒の文字列で書く
      c.addPropertyOverride("ServiceTimeout", DEPLOYMENT_WAIT.toSeconds().toString());
    }
  }
}
