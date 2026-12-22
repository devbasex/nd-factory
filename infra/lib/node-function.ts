import { fileURLToPath } from "node:url";
import type { Duration } from "aws-cdk-lib";
import { Architecture, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, type NodejsFunctionProps } from "aws-cdk-lib/aws-lambda-nodejs";
import type { Construct } from "constructs";

// スタックの Node の Lambda が共有する形: Node 24・ARM・起点の関数 handler・メモリ 256 MB（足りない関数だけが memorySize で上げる）。Docker を使わず手元の esbuild で束ねる

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const LOCK_FILE = fileURLToPath(new URL("../../package-lock.json", import.meta.url));

export type NodeFunctionProps = Omit<NodejsFunctionProps, "handler" | "projectRoot" | "depsLockFilePath" | "runtime" | "architecture" | "bundling"> & {
  functionName: string;
  entry: string;
  timeout: Duration;
};

export function nodeFunction(scope: Construct, id: string, props: NodeFunctionProps): NodejsFunction {
  return new NodejsFunction(scope, id, {
    memorySize: 256,
    ...props,
    handler: "handler",
    projectRoot: REPO_ROOT,
    depsLockFilePath: LOCK_FILE,
    runtime: Runtime.NODEJS_24_X,
    architecture: Architecture.ARM_64,
    // SDK も束ねる。実行環境に入っている SDK の版に頼らず、package-lock.json の版で動かす
    bundling: { forceDockerBundling: false, target: "node24", sourceMap: false, minify: true, externalModules: [] },
  });
}
