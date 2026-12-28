import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { CfnParameter, type Stack } from "aws-cdk-lib";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";

const STABLE_READS_PARAMETER = "StableDataReadsTo";

/**
 * 今の stable が読めるデータの形の番号の上限（docs/nd-factory/release-channels.md の「1 組だけの仕事が書く形」）を、行を書きうるすべての関数へ渡す。
 * stable のチャンネルがまだ無いので、反映のステージは渡さず、既定の空（制限なし）のままである。読む部品は packages/core/src/stable-reads.ts
 */
export function passStableReadsTo(stack: Stack): void {
  const readsTo = new CfnParameter(stack, STABLE_READS_PARAMETER, { type: "String", default: "", allowedPattern: "([1-9][0-9]*)?", description: "今の stable が読めるデータの形の番号の上限。空なら制限なし" });
  for (const construct of stack.node.findAll()) if (construct instanceof NodejsFunction) construct.addEnvironment(API_ENV_NAMES.stableDataReadsTo, readsTo.valueAsString);
}
