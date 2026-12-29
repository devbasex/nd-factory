import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brotliCompressSync } from "node:zlib";
import type { Settings } from "@nd-factory/contracts/settings";
import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import { type BuildEnvironmentVariable, BuildEnvironmentVariableType, BuildSpec, ComputeType, LinuxArmBuildImage, LinuxBuildImage, PipelineProject } from "aws-cdk-lib/aws-codebuild";
import {
  Artifact,
  ExecutionMode,
  GlobalVariables,
  Pipeline,
  PipelineType,
  ProviderType,
  Result,
  RetryMode,
} from "aws-cdk-lib/aws-codepipeline";
import {
  CodeBuildAction,
  CodeStarConnectionsSourceAction,
} from "aws-cdk-lib/aws-codepipeline-actions";
import { CfnConnection } from "aws-cdk-lib/aws-codestarconnections";
import { LambdaFunction, SnsTopic } from "aws-cdk-lib/aws-events-targets";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Code, Function as LambdaCode, Runtime } from "aws-cdk-lib/aws-lambda";
import { BlockPublicAccess, Bucket, BucketEncryption } from "aws-cdk-lib/aws-s3";
import { Topic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { ParameterTier, StringParameter } from "aws-cdk-lib/aws-ssm";
import { RegionInfo } from "aws-cdk-lib/region-info";
import type { Construct } from "constructs";
import { buildSync } from "esbuild";
import { appExecutionPolicy, appLocalExecutionPolicy, appPermissionsBoundary } from "./app-bootstrap-template.ts";
import { type GuardConfig, policyDigest } from "./assembly-check.ts";
import { ASSEMBLY_DIGEST_SHELL } from "./assembly-digest.ts";
import { DEPLOY_STALL_CODE, STALL_TOPIC_ENV } from "./deploy-stall.ts";
import { addCheckRole } from "./check-role.ts";
import { addLogGroups } from "./log-groups.ts";
import {
  appBootstrapArns,
  appQualifier,
  applyTags,
  cdkRoleArn,
  deployRoleName,
  installationPrefixes,
  launchDeclaredParameterName,
  pipelineResourceNames,
  settingsParameterName,
  stackName,
  usersTableIdentity,
} from "./naming.ts";
import { RELEASE_CLAIMS_PREFIX, RELEASES_PREFIX } from "@nd-factory/contracts/release-files";
import { WEB_BUCKET_ID } from "./diagnosis-function.ts";
import { RELEASE_CLAIM_ENV, type ReleaseClaimTarget } from "./release-claim.ts";
import { RELEASE_SEQUENCE_ENV } from "./release-manifest.ts";
import { CHAIN_PARAMETER, CHANNEL_PARAMETER, RELEASE_PARAMETER } from "./response-key-chain.ts";

// 反映のパイプラインのスタック。取る → 準備 → 反映 を CodePipeline で直に組む。人の承認の段は持たない（持ち主の決定、2026-11-25、#164）。
// 反映するのと同じ合成の結果の差分を準備の記録に残すため、差分と要約値は準備のアクションが作り、
// 反映のアクションは同じ合成の結果を照らしてから反映する。人を待たないので、反映のアクションは
// cdk deploy の直前に、起点のブランチから変えられない検査（deploy-guard.ts）を打つ。反映するのはアプリのスタックだけで、
// このスタック自身は設置のコマンドで反映する（push だけで反映の役割の権限を広げられないようにする）

// CodeStar の接続の名前の上限
const MAX_CONNECTION_NAME = 32;

// 準備のアクションの変数の名前空間。反映の設定から #{Prepare.<名前>} で読む
const PREPARE_NAMESPACE = "Prepare";

// 準備のアクションの中で、SSM から書き出した設定のファイルを置く場所。成果物には入れない
const SETTINGS_COPY = "/tmp/nd-settings.json";
// SSM のパラメーターの値を JSON の文字列のまま受ける場所
const SETTINGS_VALUE_COPY = "/tmp/nd-settings.value.json";

// JSON の文字列を解いて改行を足さずに書き、書いた中身の SHA-256 を出す。反映の側の検査と同じ数え方にする
const DECODE_SETTINGS =
  'const fs=require("node:fs");const v=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));fs.writeFileSync(process.argv[2],v);process.stdout.write(require("node:crypto").createHash("sha256").update(v,"utf8").digest("hex"))';

const INFRA_DIR = '"$CODEBUILD_SRC_DIR/infra"';

// 準備と反映のプロジェクトの実行の環境
const BUILD_ENVIRONMENT = { buildImage: LinuxBuildImage.STANDARD_7_0, computeType: ComputeType.SMALL };

// セッションのイメージの段の変数の名前空間。準備の設定から #{SessionImage.SESSION_IMAGE} で読む
const SESSION_IMAGE_NAMESPACE = "SessionImage";
// ECR Public の置き場と認証は us-east-1 にだけある
const ECR_PUBLIC_REGION = "us-east-1";
// セッションのイメージを組み立てる CPU ごとの実行の環境（apps/nd-runtime/scripts/session-image.ts の CPU の名前）。docker を使うので特権で動かす
const IMAGE_ENVIRONMENTS = {
  arm64: { buildImage: LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0, computeType: ComputeType.SMALL, privileged: true },
  amd64: { buildImage: LinuxBuildImage.STANDARD_7_0, computeType: ComputeType.SMALL, privileged: true },
} as const;
type ImageArch = keyof typeof IMAGE_ENVIRONMENTS;
type ImageStep = ImageArch | "publish" | "prune";
// 置き場の名前を受ける環境変数。手順に値を書かない
const IMAGE_REPOSITORY_ENV = "SESSION_IMAGE_REPOSITORY";
// 置いたイメージの名前（ダイジェストつき）の変数。まとめ（publish）が出し、片付け（prune）が環境変数で受ける
const SESSION_IMAGE_ENV = "SESSION_IMAGE";
const SESSION_IMAGE_SCRIPT = "apps/nd-runtime/scripts/session-image.ts";

// Docker Hub へのログイン。printf はシェルの組み込みなので、token はどのコマンドの引数にも入らない
const DOCKERHUB_LOGIN = 'printf %s "$DOCKERHUB_TOKEN" | docker login --username "$DOCKERHUB_USERNAME" --password-stdin';

// Docker Hub の認証情報を受ける環境変数。値は CodeBuild が実行のときに秘密から読み、記録では伏せる。
// その秘密 1 つを読む権限は、これを渡したプロジェクトのロールに CDK が足す。設定に秘密の名前が無ければ空で、認証なしで読む
function dockerHubVariables(s: Settings): Record<string, BuildEnvironmentVariable> {
  const secret = s.pipeline?.dockerhub_secret;
  if (secret === undefined) return {};
  const variable = (key: string) => ({ type: BuildEnvironmentVariableType.SECRETS_MANAGER, value: `${secret}:${key}` });
  return { DOCKERHUB_USERNAME: variable("username"), DOCKERHUB_TOKEN: variable("token") };
}

// ECR Public の置き場の名前（public.ecr.aws/<登録の別名>/ の後）。IAM の資源の ARN に使う
function ecrPublicRepositoryName(repository: string): string {
  return repository.split("/").slice(2).join("/");
}

// セッションのイメージの段の手順。CPU ごとのイメージを組み立てて置くか（arch）、2 つを 1 つのタグにまとめてダイジェストを出すか（publish）、
// 反映の後に古いイメージを消す（prune）。
// dockerHub が真なら、土台のイメージを取る前に Docker Hub へログインする
function sessionImageBuildSpec(step: ImageStep, dockerHub: boolean): BuildSpec {
  const commands: Record<ImageStep, string> = {
    arm64: `node ${SESSION_IMAGE_SCRIPT} build "$${IMAGE_REPOSITORY_ENV}" arm64`,
    amd64: `node ${SESSION_IMAGE_SCRIPT} build "$${IMAGE_REPOSITORY_ENV}" amd64`,
    publish: `${SESSION_IMAGE_ENV}="$(node ${SESSION_IMAGE_SCRIPT} publish "$${IMAGE_REPOSITORY_ENV}")"`,
    prune: `node ${SESSION_IMAGE_SCRIPT} prune "$${IMAGE_REPOSITORY_ENV}" "$${SESSION_IMAGE_ENV}"`,
  };
  return BuildSpec.fromObject({
    version: "0.2",
    env: { shell: "bash", ...(step === "publish" ? { "exported-variables": [SESSION_IMAGE_ENV] } : {}) },
    phases: {
      install: {
        "runtime-versions": { nodejs: 22 },
        // 束ねずに .ts をそのまま打つ。手順は Node の組み込みだけを使うので npm ci を要らない
        commands: ['n "$(cat .node-version)"', "node --version"],
      },
      build: {
        commands: [
          `aws ecr-public get-login-password --region ${ECR_PUBLIC_REGION} | docker login --username AWS --password-stdin public.ecr.aws`,
          ...(dockerHub ? [DOCKERHUB_LOGIN] : []),
          commands[step],
          ...(step === "publish" ? [`echo "セッションのイメージ $${SESSION_IMAGE_ENV}"`] : []),
        ],
      },
    },
  });
}

// 反映のアクションが入れる CDK の CLI の版。最上位の package.json の版に揃え、手元の設置のコマンドと同じ CLI で反映する
export function cdkCliVersion(): string {
  const root = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  const version = root.devDependencies?.["aws-cdk"];
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("最上位の package.json の devDependencies に aws-cdk の固定の版が無い");
  }
  return version;
}

// 準備のアクションの手順。版を指定して読んだ設定を書き出し、NDF の契約を照合してから、
// アプリのスタックだけを合成して差分と要約値を作る
export function prepareBuildSpec(s: Settings, appStack: string): BuildSpec {
  const parameter = settingsParameterName(s);
  return BuildSpec.fromObject({
    version: "0.2",
    env: {
      shell: "bash",
      "exported-variables": [
        "COMMIT",
        "ASSEMBLY_DIGEST",
        "DIGEST_PREFIX",
        "STACKS",
        "BUILD_URL",
        "SETTINGS_VERSION",
        "SETTINGS_SHA256",
        RELEASE_SEQUENCE_ENV,
      ],
    },
    phases: {
      install: {
        "runtime-versions": { nodejs: 22 },
        // リポジトリの .node-version の Node で、.ts をそのまま打つ
        commands: ['n "$(cat .node-version)"', "node --version"],
      },
      build: {
        commands: [
          // 設定の全文は記録へ出さない。版を先に読み、その版の値で合成する
          `SETTINGS_VERSION="$(aws ssm get-parameter --name ${parameter} --query Parameter.Version --output text)"`,
          `aws ssm get-parameter --name "${parameter}:$SETTINGS_VERSION" --query Parameter.Value --output json > ${SETTINGS_VALUE_COPY}`,
          // 代入だけの命令にして、node の失敗を終了コードに残す
          `SETTINGS_SHA256="$(node -e '${DECODE_SETTINGS}' ${SETTINGS_VALUE_COPY} ${SETTINGS_COPY})"`,
          "export SETTINGS_VERSION SETTINGS_SHA256",
          "npm ci",
          "mkdir -p infra/approval",
          // 食い違いで合成へ進まないよう、ほかの命令とつながずに打つ
          "npm run ndf-contract -- --summary infra/approval/ndf-contract.md",
          "npm run build:web",
          `cd ${INFRA_DIR} && ND_SETTINGS=${SETTINGS_COPY} ND_STACKS=app npx --no-install cdk synth -q -o cdk.out`,
          `cd ${INFRA_DIR} && mkdir -p approval && set -o pipefail && npx --no-install cdk diff --app cdk.out --method=template ${appStack} 2>&1 | tee approval/diff.txt`,
          `cd ${INFRA_DIR} && export ASSEMBLY_DIGEST="$(cd cdk.out && ${ASSEMBLY_DIGEST_SHELL})"`,
          'export DIGEST_PREFIX="${ASSEMBLY_DIGEST:0:12}"',
          'export COMMIT="$CODEBUILD_RESOLVED_SOURCE_VERSION"',
          `export STACKS=${appStack}`,
          'export BUILD_URL="$CODEBUILD_BUILD_URL"',
          // Release Manifest の通し番号。取れなくても反映は続けるので、番号の無い印の 0 を渡す
          `cd ${INFRA_DIR} && ${RELEASE_SEQUENCE_ENV}="$(node lib/release-claim.ts || echo 0)"`,
          `export ${RELEASE_SEQUENCE_ENV}`,
          'echo "コミット $COMMIT / 合成の結果の要約値 $ASSEMBLY_DIGEST / スタック $STACKS"',
        ],
      },
    },
    artifacts: {
      "base-directory": "infra",
      files: ["cdk.out/**/*", "approval/**/*"],
    },
  });
}

// 反映の直前の検査と、応答キーの証明（response-key-chain.ts）と、nd ランタイムの配布物の署名（runtime-release.ts）と、Release Manifest（release-manifest.ts）を
// 1 つの ESM に束ね、brotli と base64 にする。gzip では BuildSpec の上限（25,600 文字）を超える。
// 反映の段は起点のブランチのソースを受けないので、手順へ埋め込む。S3 のアセットにすると、反映のプロジェクトのロールに読み取りの権限が要る
export function bundleDeployGuard(): string {
  const result = buildSync({
    stdin: {
      // 署名の部品は core の 1 か所に置く。infra は core を import しないので、起点の文字列の中で渡す
      contents: `import { main } from "./deploy-guard.ts";
import { mainChain } from "./response-key-chain.ts";
import { mainRelease } from "./runtime-release.ts";
import { mainManifest } from "./release-manifest.ts";
import { certifyKey, declareSwitch, distributionKeyOf, fingerprintOf } from "../../packages/core/src/auth/response-signature.ts";
import { derToRaw } from "../../packages/core/src/auth/dpop.ts";
import { signRuntimeManifest } from "../../packages/core/src/auth/runtime-manifest.ts";
import { openReleaseManifest, signReleaseManifest } from "../../packages/core/src/auth/release-manifest.ts";
const commands = { "response-key-chain": () => mainChain({ certifyKey, declareSwitch, distributionKeyOf, fingerprintOf, derToRaw }), "runtime-release": () => mainRelease({ signRuntimeManifest, derToRaw }), "release-manifest": () => mainManifest({ signReleaseManifest, openReleaseManifest, fingerprintOf, derToRaw }) };
await (commands[process.argv[3]] ?? main)();
`,
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
    minify: true,
    charset: "utf8",
    logLevel: "silent",
  });
  return brotliCompressSync(result.outputFiles[0]!.contents).toString("base64");
}

// 直前の検査からこの秒数を過ぎたら、反映の前に検査をやり直す。署名の前に GitHub の上限が戻るのを待つと（runtime-release.ts）、
// 検査した設定・権限・利用者の行が、反映のときには変わっていることがある
const GUARD_VALID_SECONDS = 300;

// 反映のアクションの手順。合成し直さず、直前の検査を打ち、受けた合成の結果の要約値を数え直して、
// 準備が作った値と同じときだけ反映する
export function deployBuildSpec(appStack: string, cdkVersion: string, guard: string): BuildSpec {
  return BuildSpec.fromObject({
    version: "0.2",
    env: { shell: "bash" },
    phases: {
      install: {
        "runtime-versions": { nodejs: 22 },
        commands: [`npm install -g aws-cdk@${cdkVersion}`],
      },
      build: {
        commands: [
          `printf %s '${guard}' | base64 -d | node -e 'process.stdin.pipe(require("node:zlib").createBrotliDecompress()).pipe(process.stdout)' > /tmp/nd-deploy-guard.mjs`,
          "node /tmp/nd-deploy-guard.mjs cdk.out",
          'GUARD_PASSED_AT="$(date +%s)"',
          `ACTUAL_DIGEST="$(cd cdk.out && ${ASSEMBLY_DIGEST_SHELL})"`,
          'echo "準備が作った要約値 $EXPECTED_DIGEST / 数え直した要約値 $ACTUAL_DIGEST"',
          'if [ -z "$EXPECTED_DIGEST" ] || [ "$ACTUAL_DIGEST" != "$EXPECTED_DIGEST" ]; then echo "合成の結果が準備したものと違うため反映しない"; exit 1; fi',
          // 代入だけの命令にして、失敗を終了コードに残す。今の証明を読めないときだけ失敗する
          'RESPONSE_KEY_CHAIN="$(node /tmp/nd-deploy-guard.mjs cdk.out response-key-chain)"',
          'RUNTIME_RELEASE="$(node /tmp/nd-deploy-guard.mjs cdk.out runtime-release)"',
          'RELEASE_CHANNEL_DEV="$(node /tmp/nd-deploy-guard.mjs cdk.out release-manifest)"',
          `if [ "$(($(date +%s) - GUARD_PASSED_AT))" -gt ${GUARD_VALID_SECONDS} ]; then node /tmp/nd-deploy-guard.mjs cdk.out; fi`,
          // 前の値を引き継がせない。専用の bootstrap へ切り替える前からあるスタックは、旧い版のパラメーターの名前を持つ。
          // 空の値は、テンプレートに無いパラメーターとして渡さないよう、引数ごと省く
          `cdk deploy --app cdk.out --require-approval never --no-previous-parameters ${appStack} \${RESPONSE_KEY_CHAIN:+--parameters "${appStack}:${CHAIN_PARAMETER}=$RESPONSE_KEY_CHAIN"} \${RUNTIME_RELEASE:+--parameters "${appStack}:${RELEASE_PARAMETER}=$RUNTIME_RELEASE"} \${RELEASE_CHANNEL_DEV:+--parameters "${appStack}:${CHANNEL_PARAMETER}=$RELEASE_CHANNEL_DEV"}`,
        ],
      },
    },
  });
}

// フロントの配信のバケット。名前は CloudFormation が、スタックの名前と論理 ID を小文字にして付ける
const webBucketArn = (partition: string, appStack: string) => `arn:${partition}:s3:::${appStack}-${WEB_BUCKET_ID.toLowerCase()}*`;

// 同じ名前が無いときだけ書ける許可。条件を付けない書き込みは IAM が拒むので、作ったものを書き換えられない
const createOnly = (resource: string) => new PolicyStatement({ actions: ["s3:PutObject"], resources: [resource], conditions: { Null: { "s3:if-none-match": "false" } } });

export type PipelineStackProps = StackProps & {
  settings: Settings;
  // パイプラインが反映するアプリのスタックの名前
  appStackName: string;
};

// 検査へ渡す名前と ARN、承認した方針の本文の要約値。パイプラインのスタックは人の承認の後に反映するので、
// この合成の時点の方針が承認したものになる
export function guardConfig(stack: Stack, s: Settings, appStack: string): GuardConfig {
  const { partition, account, region } = stack;
  const target = { partition, account, region };
  const qualifier = appQualifier(s);
  const names = pipelineResourceNames(s);
  if (!s.pipeline) throw new Error("設定のファイルに pipeline が無いため、反映の直前の検査の値を作れない");
  // 方針の本文は app-bootstrap のコマンドと同じ値で作る。要約値を数えるので、パーティションは token にしない
  const input = { partition: RegionInfo.get(region).partition ?? "aws", account, region, settings: s, directRoleArns: [] };
  return {
    ...target,
    appStack,
    pipelineName: names.pipeline,
    pipelineStack: stackName(s, "pipeline"),
    settingsParameter: names.settingsParameter,
    recordParameter: launchDeclaredParameterName(s),
    qualifier,
    repository: s.pipeline.repository,
    branch: s.pipeline.branch,
    deployRoleName: deployRoleName(s, region),
    appArns: {
      executionRole: cdkRoleArn(target, qualifier, "cfn-exec"),
      deployRole: cdkRoleArn(target, qualifier, "deploy"),
      filePublishingRole: cdkRoleArn(target, qualifier, "file-publishing"),
      ...appBootstrapArns(target, s),
    },
    policyDigests: {
      execution: policyDigest(appExecutionPolicy(input)),
      localExecution: policyDigest(appLocalExecutionPolicy(input)),
      boundary: policyDigest(appPermissionsBoundary(input)),
    },
    usersTable: usersTableIdentity(s),
  };
}

export class PipelineStack extends Stack {
  constructor(scope: Construct, id: string, props: PipelineStackProps) {
    super(scope, id, props);
    const s = props.settings;
    const p = s.pipeline;
    if (!p) throw new Error("設定のファイルに pipeline が無いため、反映のパイプラインのスタックを作れない");
    const names = pipelineResourceNames(s);
    if (names.connection.length > MAX_CONNECTION_NAME) {
      throw new Error(
        `GitHub との接続の名前 ${names.connection} が ${MAX_CONNECTION_NAME} 文字を超える（${names.connection.length} 文字）。prefix か environment を短くする`,
      );
    }
    // この設置の秘密の頭の下は、反映の段が引き受ける実行のロールが読める（app-bootstrap-template.ts）
    if (p.dockerhub_secret?.startsWith(`${installationPrefixes(s).secret}/`)) {
      throw new Error("pipeline.dockerhub_secret は <prefix>/<environment>/ の外の名前にする（反映の段から読めるため）");
    }
    const [owner, repo] = p.repository.split("/") as [string, string];

    // 作った直後は PENDING。組織の持ち主がコンソールで有効にする
    const connection = new CfnConnection(this, "GitHubConnection", {
      connectionName: names.connection,
      providerType: "GitHub",
    });

    const artifactBucket = new Bucket(this, "ArtifactBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // 反映は準備のすぐ後に続くので、成果物を読み返すのは、反映の段を止めている間と、失敗を調べる間だけ（docs/nd-factory/detail/cost.md の「反映のパイプラインの費用」。#2123）
      lifecycleRules: [{ expiration: Duration.days(7) }],
    });

    const topic = new Topic(this, "NotifyTopic", { topicName: names.notifyTopic });
    for (const email of p.notify_emails ?? []) topic.addSubscription(new EmailSubscription(email));

    // 運用する環境の設定のファイルの正本。準備のアクションがここから読む
    const settingsParam = new StringParameter(this, "SettingsParameter", {
      parameterName: names.settingsParameter,
      stringValue: JSON.stringify(s, null, 2),
      tier: ParameterTier.STANDARD,
    });

    // アプリ専用の bootstrap の役割。CodeBuild の役割はこれを引き受ける
    const guard = guardConfig(this, s, props.appStackName);
    const prepareProject = this.createPrepareProject(s, props.appStackName, guard, settingsParam);
    const deployProject = this.createDeployProject(s, props.appStackName, guard);

    const source = new Artifact("Source");
    const assembly = new Artifact("Assembly");

    const imageActions = p.session_image ? this.createSessionImageActions(s, p.session_image.repository, source) : null;
    const prepareAction = new CodeBuildAction({
      actionName: "Prepare",
      project: prepareProject,
      input: source,
      outputs: [assembly],
      variablesNamespace: PREPARE_NAMESPACE,
      // 束ねる nd ランタイムに、置いたセッションのイメージを入れる。PC はそれを取り、組み立てない
      ...(imageActions ? { environmentVariables: { ND_SESSION_IMAGE: { value: imageActions.published } } } : {}),
    });

    // 反映の直前の検査は始まり方が push のトリガーの実行だけを通すため、ソースの変更の検知は使わない
    const sourceAction = new CodeStarConnectionsSourceAction({
      actionName: "Source",
      connectionArn: connection.attrConnectionArn,
      owner,
      repo,
      branch: p.branch,
      output: source,
      triggerOnPush: false,
    });

    const pipeline = new Pipeline(this, "Pipeline", {
      pipelineName: names.pipeline,
      pipelineType: PipelineType.V2,
      executionMode: ExecutionMode.SUPERSEDED,
      artifactBucket,
      restartExecutionOnUpdate: false,
      triggers: [
        {
          providerType: ProviderType.CODE_STAR_SOURCE_CONNECTION,
          gitConfiguration: { sourceAction, pushFilter: [{ branchesIncludes: [p.branch] }] },
        },
      ],
      stages: [
        { stageName: "Source", actions: [sourceAction] },
        ...(imageActions ? [{ stageName: "SessionImage", actions: imageActions.build }] : []),
        { stageName: "Prepare", actions: [prepareAction] },
        {
          stageName: "Deploy",
          actions: [
            new CodeBuildAction({
              actionName: "Deploy",
              project: deployProject,
              input: assembly,
              environmentVariables: {
                EXPECTED_DIGEST: { value: prepareAction.variable("ASSEMBLY_DIGEST") },
                SETTINGS_VERSION: { value: prepareAction.variable("SETTINGS_VERSION") },
                SETTINGS_SHA256: { value: prepareAction.variable("SETTINGS_SHA256") },
                [RELEASE_SEQUENCE_ENV]: { value: prepareAction.variable(RELEASE_SEQUENCE_ENV) },
                PIPELINE_EXECUTION_ID: { value: GlobalVariables.executionId },
              },
            }),
          ],
        },
        // 反映が済んでから消す。前の段で止まった実行は何も消さないので、配っている nd ランタイムが指すイメージが残る。
        // AWS の一時的な混雑で CodeBuild が始まらないことがあるので、失敗したら CodePipeline が 1 回だけやり直す（#3306）
        ...(imageActions
          ? [{ stageName: "SessionImagePrune", actions: [imageActions.prune], onFailure: { result: Result.RETRY, retryMode: RetryMode.FAILED_ACTIONS } }]
          : []),
      ],
    });

    const failed = pipeline.onStateChange("FailedNotice", {
      target: new SnsTopic(topic),
      ruleName: names.failedRule,
      eventPattern: { detail: { state: ["FAILED"] } },
    });
    // 失敗が続いたら、1 回ごとの失敗の知らせとは別に「反映が止まっている」を送る（deploy-stall.ts。#1333）
    const stalled = new LambdaCode(this, "StalledNotice", {
      functionName: names.stalledFunction,
      runtime: Runtime.NODEJS_24_X,
      handler: "index.handler",
      code: Code.fromInline(DEPLOY_STALL_CODE),
      timeout: Duration.seconds(30),
      environment: { [STALL_TOPIC_ENV]: topic.topicArn },
    });
    stalled.addToRolePolicy(new PolicyStatement({ actions: ["codepipeline:ListPipelineExecutions"], resources: [pipeline.pipelineArn] }));
    topic.grantPublish(stalled);
    failed.addTarget(new LambdaFunction(stalled));

    if (p.check_role) addCheckRole(this, s, p.check_role, props.appStackName);
    addLogGroups(this);

    applyTags(this, s);
  }

  // セッションのイメージの段（docs/nd-factory/detail/pipeline.md の「セッションのイメージ」）。CPU ごとに組み立てて置き、
  // 両方が済んだら 1 つのタグにまとめる。反映の後の段で古いイメージを消す。権限は、この置き場 1 つを読むことと、置く（組み立てとまとめ）か消す（片付け）ことだけにする
  private createSessionImageActions(s: Settings, repository: string, source: Artifact): { build: CodeBuildAction[]; prune: CodeBuildAction; published: string } {
    const names = pipelineResourceNames(s);
    const repositoryArn = `arn:${this.partition}:ecr-public::${this.account}:repository/${ecrPublicRepositoryName(repository)}`;
    const project = (step: ImageStep, id: string): PipelineProject => {
      // まとめ（publish）と片付け（prune）は Docker Hub を読まないので、認証情報を渡さない
      const builds = step === "arm64" || step === "amd64";
      const dockerHub = builds ? dockerHubVariables(s) : {};
      const made = new PipelineProject(this, id, {
        projectName: names.imageProjects[step],
        buildSpec: sessionImageBuildSpec(step, Object.keys(dockerHub).length > 0),
        environment: builds ? IMAGE_ENVIRONMENTS[step] : { ...BUILD_ENVIRONMENT, privileged: true },
        environmentVariables: { [IMAGE_REPOSITORY_ENV]: { value: repository }, ...dockerHub },
        timeout: Duration.minutes(60),
      });
      // ECR Public の認証。AWS の管理ポリシー（AmazonElasticContainerRegistryPublicFullAccess）と同じく、条件を付けない。
      // sts:AWSServiceName を ecr-public.amazonaws.com に限ると、検証環境で docker login が断られた（#2056）
      made.addToRolePolicy(new PolicyStatement({ actions: ["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"], resources: ["*"] }));
      made.addToRolePolicy(
        new PolicyStatement({
          actions: [
            "ecr-public:DescribeImages",
            ...(step === "prune"
              ? ["ecr-public:BatchDeleteImage"]
              : [
                  "ecr-public:BatchCheckLayerAvailability",
                  "ecr-public:InitiateLayerUpload",
                  "ecr-public:UploadLayerPart",
                  "ecr-public:CompleteLayerUpload",
                  "ecr-public:PutImage",
                ]),
          ],
          resources: [repositoryArn],
        }),
      );
      return made;
    };
    const builds = [
      new CodeBuildAction({ actionName: "Build-arm64", project: project("arm64", "SessionImageArm64Project"), input: source, runOrder: 1 }),
      new CodeBuildAction({ actionName: "Build-amd64", project: project("amd64", "SessionImageAmd64Project"), input: source, runOrder: 1 }),
    ];
    const publish = new CodeBuildAction({
      actionName: "Publish",
      project: project("publish", "SessionImagePublishProject"),
      input: source,
      runOrder: 2,
      variablesNamespace: SESSION_IMAGE_NAMESPACE,
    });
    const published = publish.variable(SESSION_IMAGE_ENV);
    const prune = new CodeBuildAction({
      actionName: "Prune",
      project: project("prune", "SessionImagePruneProject"),
      input: source,
      environmentVariables: { [SESSION_IMAGE_ENV]: { value: published } },
    });
    return { build: [...builds, publish], prune, published };
  }

  // 準備のプロジェクトと、その権限
  private createPrepareProject(s: Settings, appStack: string, guard: GuardConfig, settingsParam: StringParameter): PipelineProject {
    const claimTarget: ReleaseClaimTarget = { region: guard.region, account: guard.account, appStack, lookupRole: cdkRoleArn(guard, guard.qualifier, "lookup") };
    const prepareProject = new PipelineProject(this, "PrepareProject", {
      projectName: pipelineResourceNames(s).prepareProject,
      buildSpec: prepareBuildSpec(s, appStack),
      environment: BUILD_ENVIRONMENT,
      environmentVariables: { ...dockerHubVariables(s), [RELEASE_CLAIM_ENV]: { value: this.toJsonString(claimTarget) } },
      timeout: Duration.minutes(30),
    });
    // 読むだけ: 設定のパラメーターと、差分のための lookup の役割
    prepareProject.addToRolePolicy(
      new PolicyStatement({ actions: ["ssm:GetParameter"], resources: [settingsParam.parameterArn] }),
    );
    prepareProject.addToRolePolicy(new PolicyStatement({ actions: ["sts:AssumeRole"], resources: [cdkRoleArn(guard, guard.qualifier, "lookup")] }));
    // Release Manifest の通し番号を取る。見えるのは取った番号の名前だけで、書けるのは新しい番号だけ
    const webBucket = webBucketArn(this.partition, appStack);
    prepareProject.addToRolePolicy(
      new PolicyStatement({ actions: ["s3:ListBucket"], resources: [webBucket], conditions: { StringEquals: { "s3:prefix": RELEASE_CLAIMS_PREFIX } } }),
    );
    prepareProject.addToRolePolicy(createOnly(`${webBucket}/${RELEASE_CLAIMS_PREFIX}*`));
    return prepareProject;
  }

  // 反映のプロジェクトと、その役割と権限
  private createDeployProject(s: Settings, appStack: string, guard: GuardConfig): PipelineProject {
    const names = pipelineResourceNames(s);
    const bootstrapRole = (kind: string) => cdkRoleArn(guard, guard.qualifier, kind);
    const arn = (service: string, resource: string) => `arn:${this.partition}:${service}:${this.region}:${this.account}:${resource}`;

    // bootstrap の信頼ポリシーがこの名前を指すので、固定する
    const deployRole = new Role(this, "DeployProjectRole", {
      roleName: guard.deployRoleName,
      assumedBy: new ServicePrincipal("codebuild.amazonaws.com"),
    });
    const deployProject = new PipelineProject(this, "DeployProject", {
      projectName: names.deployProject,
      buildSpec: deployBuildSpec(appStack, cdkCliVersion(), bundleDeployGuard()),
      environment: BUILD_ENVIRONMENT,
      environmentVariables: { ND_GUARD_CONFIG: { value: this.toJsonString(guard) } },
      role: deployRole,
      // 反映に 60 分と、署名の 2 回の読み取りがそれぞれ GitHub の上限が戻るのを待つ分（1 回 65 分まで。runtime-release.ts）
      timeout: Duration.minutes(60 + 2 * 65),
    });
    deployProject.addToRolePolicy(
      new PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: ["deploy", "file-publishing", "image-publishing", "cfn-exec"].map(bootstrapRole),
      }),
    );
    // 直前の検査の読み取り。パイプラインの ARN は参照すると循環するので名前から組み立てる
    deployProject.addToRolePolicy(
      new PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [guard.settingsParameter, guard.recordParameter].map((name) => arn("ssm", `parameter${name}`)),
      }),
    );
    deployProject.addToRolePolicy(
      new PolicyStatement({ actions: ["codepipeline:GetPipelineExecution"], resources: [arn("codepipeline", names.pipeline)] }),
    );
    deployProject.addToRolePolicy(
      new PolicyStatement({
        actions: ["iam:ListAttachedRolePolicies", "iam:ListRolePolicies", "iam:GetRole", "iam:SimulatePrincipalPolicy"],
        resources: [guard.appArns.executionRole, guard.appArns.deployRole],
      }),
    );
    deployProject.addToRolePolicy(
      new PolicyStatement({
        actions: ["iam:GetPolicy", "iam:GetPolicyVersion"],
        resources: [guard.appArns.executionPolicy, guard.appArns.localExecutionPolicy, guard.appArns.boundaryPolicy],
      }),
    );
    // db-users を作り直す反映の前の検査（#4 の決定 6）。反映済みのアプリのスタックのテンプレートと、db-users の行の数だけを読む。
    // 数えるのは反映済みの名前の表で、名前を変える反映では次の名前と違い、合成のときに分からない。
    // この設置の表の名前の頭で絞り、件数だけの Scan に絞る。資源の * は / にも当たるので、索引は拒む文で外す（#595）
    const installationTables = arn("dynamodb", `table/${installationPrefixes(s).resource}-*`);
    deployProject.addToRolePolicy(
      new PolicyStatement({ actions: ["cloudformation:GetTemplate"], resources: [arn("cloudformation", `stack/${appStack}/*`)] }),
    );
    deployProject.addToRolePolicy(
      new PolicyStatement({
        actions: ["dynamodb:Scan"],
        resources: [installationTables],
        conditions: { StringEquals: { "dynamodb:Select": "COUNT" } },
      }),
    );
    deployProject.addToRolePolicy(
      new PolicyStatement({ effect: Effect.DENY, actions: ["dynamodb:Scan"], resources: [`${installationTables}/index/*`] }),
    );
    // 準備が取った通し番号と前の Release Manifest を読み、新しい Release Manifest を置く
    const releases = `${webBucketArn(this.partition, appStack)}/${RELEASES_PREFIX}`;
    deployProject.addToRolePolicy(new PolicyStatement({ actions: ["s3:GetObject"], resources: [`${releases}*`] }));
    deployProject.addToRolePolicy(createOnly(`${releases}*.jws`));
    return deployProject;
  }
}
