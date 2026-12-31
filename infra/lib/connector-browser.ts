import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { Duration, type Stack } from "aws-cdk-lib";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import { Architecture, DockerImageCode, DockerImageFunction, type Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { buildSync } from "esbuild";
import type { AppResourceNames } from "./naming.ts";

// ブラウザーの関数（docs/nd-factory/connector-connections.md の「ブラウザーの関数」）。設定の connector_browser が true のときだけ作る

const API = new URL("../../apps/api/", import.meta.url);
const apiFile = (path: string): string => fileURLToPath(new URL(path, API));

/** イメージのビルドの文脈を dir に作る。playwright-core は束ねると動かないので、apps/api と同じ版をイメージの中で入れる */
function writeImageContext(dir: string): void {
  const { dependencies } = JSON.parse(readFileSync(apiFile("package.json"), "utf8")) as { dependencies: Record<string, string> };
  copyFileSync(apiFile("src/modules/connectors/browser/Dockerfile"), join(dir, "Dockerfile"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, dependencies: { "playwright-core": dependencies["playwright-core"] } }));
  buildSync({
    entryPoints: [apiFile("src/entries/connector-browser-fn.ts")],
    outfile: join(dir, "index.js"),
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node24",
    minify: true,
    external: ["playwright-core"],
    logLevel: "silent",
  });
}

/** 関数とイメージを作り、中継の関数だけに呼ぶことを許して、名前を渡す */
export function addConnectorBrowser(stack: Stack, names: Pick<AppResourceNames, "connectorBrowserFunction">, relay: LambdaFunction): void {
  const context = mkdtempSync(join(tmpdir(), "nd-connector-browser-"));
  try {
    writeImageContext(context);
    const fn = new DockerImageFunction(stack, "ConnectorBrowserFunction", {
      functionName: names.connectorBrowserFunction,
      code: DockerImageCode.fromImageAsset(context, { platform: Platform.LINUX_ARM64 }),
      architecture: Architecture.ARM_64,
      memorySize: 2048,
      // 中継が答えを待つ期限（60 秒）より短くし、中継が諦めた後に手順を動かし続けない
      timeout: Duration.seconds(50),
    });
    fn.grantInvoke(relay);
    relay.addEnvironment(API_ENV_NAMES.connectorBrowserFunctionName, fn.functionName);
  } finally {
    // 合成の結果には、アセットの写しが入っている
    rmSync(context, { recursive: true, force: true });
  }
}
