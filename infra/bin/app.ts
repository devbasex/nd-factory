import { fileURLToPath } from "node:url";
import { RELEASE_NUMBER_ENV, serviceVersion } from "@nd-factory/contracts/git-version";
import { App, DefaultStackSynthesizer } from "aws-cdk-lib";
import { ManagedPolicy, PermissionsBoundary } from "aws-cdk-lib/aws-iam";
import { AppStack } from "../lib/app-stack.ts";
import { STACK_KEYS, type StackKey, appBootstrapNames, appQualifier, stackName } from "../lib/naming.ts";
import { PipelineStack } from "../lib/pipeline-stack.ts";
import { loadSettingsFile } from "../lib/settings-file.ts";

// 合成のエントリポイント。設定のファイルと作るスタックを環境変数から受ける。
// アカウントとリージョンは CDK_DEFAULT_* から受け、lookup を使わないため資格情報なしで合成できる

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const DEFAULT_WEB_DIST = fileURLToPath(new URL("../../apps/web/dist", import.meta.url));

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`環境変数 ${name} が無い`);
  return value;
}

function isStackKey(value: string): value is StackKey {
  return (STACK_KEYS as readonly string[]).includes(value);
}

function selectedStacks(env: NodeJS.ProcessEnv, hasPipeline: boolean): StackKey[] {
  const raw = env.ND_STACKS;
  if (!raw) return hasPipeline ? ["app", "pipeline"] : ["app"];
  const keys = raw.split(",").map((k) => k.trim());
  const unknown = keys.filter((k) => !isStackKey(k));
  if (unknown.length > 0) throw new Error(`ND_STACKS に知らないスタックがある: ${unknown.join(", ")}（app と pipeline だけ）`);
  return keys as StackKey[];
}

export function buildApp(app: App, env: NodeJS.ProcessEnv): void {
  const settingsPath = required(env, "ND_SETTINGS");
  const account = required(env, "CDK_DEFAULT_ACCOUNT");
  const region = required(env, "CDK_DEFAULT_REGION");
  const settings = loadSettingsFile(settingsPath, (line) => console.error(line));
  const stacks = selectedStacks(env, settings.pipeline !== undefined);
  if (stacks.includes("pipeline") && !settings.pipeline) {
    throw new Error("設定のファイルに pipeline が無いため、pipeline のスタックは作れない");
  }
  const target = { account, region };
  const appStackName = stackName(settings, "app");

  if (stacks.includes("app")) {
    // 反映のパイプラインがある設置は、人を待たずに反映するので、アプリ専用の bootstrap で合成して
    // すべてのロールに権限の境界を付ける。パイプラインの無い設置は既定の bootstrap のまま
    const appStack = new AppStack(app, appStackName, {
      env: target,
      settings,
      serviceVersion: serviceVersion(REPO, "HEAD", env[RELEASE_NUMBER_ENV]),
      webDistPath: env.ND_WEB_DIST || DEFAULT_WEB_DIST,
      // 束ねた nd ランタイム。省くとスタックの既定の場所（npm run build:web が作る）を読む
      ...(env.ND_RUNTIME_BUNDLE ? { ndRuntimeBundlePath: env.ND_RUNTIME_BUNDLE } : {}),
      ...(env.ND_SESSION_IMAGE ? { sessionImage: env.ND_SESSION_IMAGE } : {}),
      ...(settings.pipeline ? { synthesizer: new DefaultStackSynthesizer({ qualifier: appQualifier(settings) }) } : {}),
    });
    if (settings.pipeline) {
      const boundary = ManagedPolicy.fromManagedPolicyName(appStack, "AppBoundary", appBootstrapNames(settings).boundaryPolicy);
      PermissionsBoundary.of(appStack).apply(boundary);
    }
  }
  if (stacks.includes("pipeline")) {
    new PipelineStack(app, stackName(settings, "pipeline"), { env: target, settings, appStackName });
  }
}

if (import.meta.main) {
  const app = new App();
  buildApp(app, process.env);
  app.synth();
}
