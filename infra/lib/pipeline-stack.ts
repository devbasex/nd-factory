import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { brotliCompressSync } from "node:zlib";
import { DEPLOY_INTERVAL_MINUTES, DEPLOY_PATHS } from "@nd-factory/contracts/deploy-batching";
import type { Settings } from "@nd-factory/contracts/settings";
import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import { type BuildEnvironmentVariable, BuildEnvironmentVariableType, BuildSpec, ComputeType, LinuxArmBuildImage, LinuxBuildImage, PipelineProject } from "aws-cdk-lib/aws-codebuild";
import {
  Artifact,
  type Conditions,
  ExecutionMode,
  GlobalVariables,
  Pipeline,
  PipelineType,
  ProviderType,
  Result,
  RetryMode,
  type StageProps,
  Rule as StageRule,
} from "aws-cdk-lib/aws-codepipeline";
import {
  CodeBuildAction,
  CodeStarConnectionsSourceAction,
} from "aws-cdk-lib/aws-codepipeline-actions";
import { CfnConnection } from "aws-cdk-lib/aws-codestarconnections";
import { Rule, Schedule } from "aws-cdk-lib/aws-events";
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
import { deployGateCode, GATE_PIPELINE_ENV, GATE_STAGE_ENV } from "./deploy-gate.ts";
import { DEPLOY_STALL_CODE, STALL_TOPIC_ENV } from "./deploy-stall.ts";
import { addCheckRole } from "./check-role.ts";
import { addLogGroups } from "./log-groups.ts";
import {
  appBootstrapArns,
  appQualifier,
  applyTags,
  cdkRoleArn,
  deployRoleName,
  imageRepositoryName,
  installationPrefixes,
  launchDeclaredParameterName,
  pipelineResourceNames,
  settingsParameterName,
  stackName,
  usersTableIdentity,
} from "./naming.ts";
import { RELEASE_NUMBER_ENV } from "@nd-factory/contracts/git-version";
import { RELEASE_CLAIMS_PREFIX, RELEASES_PREFIX } from "@nd-factory/contracts/release-files";
import { WEB_BUCKET_ID } from "./diagnosis-function.ts";
import { DEV_NUMBER_OPTION, RELEASE_CLAIM_ENV, type ReleaseClaimTarget } from "./release-claim.ts";
import { RELEASE_SEQUENCE_ENV } from "./release-manifest.ts";
import { CHAIN_PARAMETER, CHANNEL_PARAMETER, CHANNEL_RUNTIME_PARAMETER, RELEASE_PARAMETER } from "./response-key-chain.ts";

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

// 組み立てが要るかを見る段の変数の名前空間。イメージの段に入る条件が #{SessionImageCheck.IMAGE_BUILD_NEEDED} で読む
const IMAGE_CHECK_NAMESPACE = "SessionImageCheck";
const IMAGE_BUILD_NEEDED = "IMAGE_BUILD_NEEDED";
// ECR Public の置き場と認証は us-east-1 にだけある
const ECR_PUBLIC_REGION = "us-east-1";
// セッションのイメージを組み立てる CPU ごとの実行の環境（apps/nd-runtime/scripts/session-image.ts の CPU の名前）。docker を使うので特権で動かす
const IMAGE_ENVIRONMENTS = {
  arm64: { buildImage: LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0, computeType: ComputeType.SMALL, privileged: true },
  amd64: { buildImage: LinuxBuildImage.STANDARD_7_0, computeType: ComputeType.SMALL, privileged: true },
} as const;
type ImageArch = keyof typeof IMAGE_ENVIRONMENTS;
type ImageStep = "check" | ImageArch | "publish" | "prune";
// 置き場の名前を受ける環境変数。手順に値を書かない
const IMAGE_REPOSITORY_ENV = "SESSION_IMAGE_REPOSITORY";
// 置いたイメージの名前（ダイジェストつき）の変数。準備が置き場から読んで束ねる nd ランタイムに入れ、片付け（prune）が環境変数で受ける
const SESSION_IMAGE_ENV = "ND_SESSION_IMAGE";
const SESSION_IMAGE_SCRIPT = "apps/nd-runtime/scripts/session-image.ts";

// ブラウザーの関数のイメージの置き場の名前を受ける環境変数。手順に値を書かない
const BROWSER_IMAGE_REPOSITORY_ENV = "BROWSER_IMAGE_REPOSITORY";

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

// 置き場 1 つのイメージの一覧を読む許可
const readImages = (repositoryArn: string) => new PolicyStatement({ actions: ["ecr-public:DescribeImages"], resources: [repositoryArn] });

// セッションのイメージの段の手順。組み立てが要るかを変数に出すか（check）、CPU ごとのイメージを組み立てて置くか（arch）、2 つを 1 つのタグにまとめるか（publish）、
// 反映の後に古いイメージを消す（prune）。
// dockerHub が真なら、土台のイメージを取る前に Docker Hub へログインする
function sessionImageBuildSpec(step: ImageStep, dockerHub: boolean): BuildSpec {
  const commands: Record<ImageStep, string> = {
    check: `${IMAGE_BUILD_NEEDED}="$(node ${SESSION_IMAGE_SCRIPT} check "$${IMAGE_REPOSITORY_ENV}")"`,
    arm64: `node ${SESSION_IMAGE_SCRIPT} build "$${IMAGE_REPOSITORY_ENV}" arm64`,
    amd64: `node ${SESSION_IMAGE_SCRIPT} build "$${IMAGE_REPOSITORY_ENV}" amd64`,
    publish: `node ${SESSION_IMAGE_SCRIPT} publish "$${IMAGE_REPOSITORY_ENV}"`,
    prune: `node ${SESSION_IMAGE_SCRIPT} prune "$${IMAGE_REPOSITORY_ENV}" "$${SESSION_IMAGE_ENV}"`,
  };
  return BuildSpec.fromObject({
    version: "0.2",
    env: { shell: "bash", ...(step === "check" ? { "exported-variables": [IMAGE_BUILD_NEEDED] } : {}) },
    phases: {
      install: {
        "runtime-versions": { nodejs: 22 },
        // 束ねずに .ts をそのまま打つ。手順は Node の組み込みだけを使うので npm ci を要らない
        commands: ['n "$(cat .node-version)"', "node --version"],
      },
      build: {
        commands: [
          // 組み立てが要るかは、docker を使わずに置き場の一覧だけで決まる
          ...(step === "check" ? [] : [`aws ecr-public get-login-password --region ${ECR_PUBLIC_REGION} | docker login --username AWS --password-stdin public.ecr.aws`]),
          ...(dockerHub ? [DOCKERHUB_LOGIN] : []),
          commands[step],
          ...(step === "check" ? [`echo "イメージの組み立てが要るか: $${IMAGE_BUILD_NEEDED}"`] : []),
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
  const image = s.pipeline?.session_image !== undefined;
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
        ...(image ? [SESSION_IMAGE_ENV] : []),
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
          // 束ねる nd ランタイムに、置き場にある今のイメージの名前を入れる。PC はそれを取り、組み立てない。イメージの段を飛ばしたときは、前のイメージの名前になる
          ...(image ? [`${SESSION_IMAGE_ENV}="$(node ${SESSION_IMAGE_SCRIPT} resolve "$${IMAGE_REPOSITORY_ENV}")"`, `export ${SESSION_IMAGE_ENV}`] : []),
          // 束ねと合成が使うので、その前に通し番号と dev の番号（<通し番号>,<番号>）を取る。取れなければ、番号の無い印の 0 と空を渡し、年月日の番号のまま続ける
          `RELEASE_CLAIMED="$(node infra/lib/release-claim.ts ${DEV_NUMBER_OPTION} || echo 0,)"`,
          `export ${RELEASE_SEQUENCE_ENV}="\${RELEASE_CLAIMED%%,*}" ${RELEASE_NUMBER_ENV}="\${RELEASE_CLAIMED#*,}"`,
          "npm run build:web",
          `cd ${INFRA_DIR} && ND_SETTINGS=${SETTINGS_COPY} ND_STACKS=app npx --no-install cdk synth -q -o cdk.out`,
          `cd ${INFRA_DIR} && mkdir -p approval && set -o pipefail && npx --no-install cdk diff --app cdk.out --method=template ${appStack} 2>&1 | tee approval/diff.txt`,
          `cd ${INFRA_DIR} && export ASSEMBLY_DIGEST="$(cd cdk.out && ${ASSEMBLY_DIGEST_SHELL})"`,
          'export DIGEST_PREFIX="${ASSEMBLY_DIGEST:0:12}"',
          'export COMMIT="$CODEBUILD_RESOLVED_SOURCE_VERSION"',
          `export STACKS=${appStack}`,
          'export BUILD_URL="$CODEBUILD_BUILD_URL"',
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
import { signRuntimeManifest, verifyRuntimeManifest } from "../../packages/core/src/auth/runtime-manifest.ts";
import { openReleaseManifest, signReleaseManifest } from "../../packages/core/src/auth/release-manifest.ts";
const commands = { "response-key-chain": () => mainChain({ certifyKey, declareSwitch, distributionKeyOf, fingerprintOf, derToRaw }), "runtime-release": () => mainRelease({ signRuntimeManifest, verifyRuntimeManifest, fingerprintOf, derToRaw }), "release-manifest": () => mainManifest({ signReleaseManifest, openReleaseManifest, fingerprintOf, derToRaw }) };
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
          // 文字数の上限に近いので、ファイルの名前を短くし、node -e が初めから持つ zlib を使う
          `printf %s '${guard}' | base64 -d | node -e 'process.stdin.pipe(zlib.createBrotliDecompress()).pipe(process.stdout)' > /tmp/guard.mjs`,
          "node /tmp/guard.mjs cdk.out",
          'GUARD_PASSED_AT="$(date +%s)"',
          `ACTUAL_DIGEST="$(cd cdk.out && ${ASSEMBLY_DIGEST_SHELL})"`,
          'echo "準備が作った要約値 $EXPECTED_DIGEST / 数え直した要約値 $ACTUAL_DIGEST"',
          'if [ -z "$EXPECTED_DIGEST" ] || [ "$ACTUAL_DIGEST" != "$EXPECTED_DIGEST" ]; then echo "合成の結果が準備したものと違うため反映しない"; exit 1; fi',
          // 代入だけの命令にして、失敗を終了コードに残す。今の証明を読めないときだけ失敗する
          'RESPONSE_KEY_CHAIN="$(node /tmp/guard.mjs cdk.out response-key-chain)"',
          'RUNTIME_RELEASE="$(node /tmp/guard.mjs cdk.out runtime-release)"',
          // <通し番号>,<nd ランタイムの版>。どちらも空のことがある
          'RELEASE_CHANNEL_DEV="$(node /tmp/guard.mjs cdk.out release-manifest)"',
          'RELEASE_CHANNEL_DEV_SEQUENCE="${RELEASE_CHANNEL_DEV%%,*}" RELEASE_CHANNEL_DEV_RUNTIME="${RELEASE_CHANNEL_DEV#*,}"',
          `if [ "$(($(date +%s) - GUARD_PASSED_AT))" -gt ${GUARD_VALID_SECONDS} ]; then node /tmp/guard.mjs cdk.out; fi`,
          // 前の値を引き継がせない。専用の bootstrap へ切り替える前からあるスタックは、旧い版のパラメーターの名前を持つ。
          // 空の値は、テンプレートに無いパラメーターとして渡さないよう、引数ごと省く
          // スタックの名前が長い設置でも文字数の上限に収まるよう、名前は 1 回だけ書く
          `APP=${appStack}; cdk deploy --app cdk.out --require-approval never --no-previous-parameters $APP \${RESPONSE_KEY_CHAIN:+--parameters "$APP:${CHAIN_PARAMETER}=$RESPONSE_KEY_CHAIN"} \${RUNTIME_RELEASE:+--parameters "$APP:${RELEASE_PARAMETER}=$RUNTIME_RELEASE"} \${RELEASE_CHANNEL_DEV_SEQUENCE:+--parameters "$APP:${CHANNEL_PARAMETER}=$RELEASE_CHANNEL_DEV_SEQUENCE"} \${RELEASE_CHANNEL_DEV_RUNTIME:+--parameters "$APP:${CHANNEL_RUNTIME_PARAMETER}=$RELEASE_CHANNEL_DEV_RUNTIME"}`,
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
    ...(s.connector_browser ? { imageRepository: imageRepositoryName(target, s) } : {}),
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

    const prepareAction = new CodeBuildAction({
      actionName: "Prepare",
      project: prepareProject,
      input: source,
      outputs: [assembly],
      variablesNamespace: PREPARE_NAMESPACE,
    });
    const imageStages = p.session_image ? this.createSessionImageStages(s, p.session_image.repository, source, prepareAction.variable(SESSION_IMAGE_ENV)) : null;
    const gateStage = imageStages ? imageStages.check.stageName : "Prepare";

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
          gitConfiguration: { sourceAction, pushFilter: [{ branchesIncludes: [p.branch], filePathsIncludes: [...DEPLOY_PATHS] }] },
        },
      ],
      stages: [
        { stageName: "Source", actions: [sourceAction] },
        ...(imageStages ? [imageStages.check, imageStages.build] : []),
        { stageName: "Prepare", actions: [prepareAction] },
        ...(s.connector_browser ? [this.createBrowserImageStage(s, source, assembly)] : []),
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
        ...(imageStages ? [imageStages.prune] : []),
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

    this.addDeployGate(names, pipeline, gateStage);

    if (p.check_role) addCheckRole(this, s, p.check_role, props.appStackName);
    addLogGroups(this);

    applyTags(this, s);
  }

  // まとめの入口（取る段の次の段の入口）を開け閉めする関数（deploy-gate.ts）。許すのは、このパイプラインの状態を読むことと、この入口 1 つの開け閉めだけ
  private addDeployGate(names: ReturnType<typeof pipelineResourceNames>, pipeline: Pipeline, gateStage: string): void {
    const gate = new LambdaCode(this, "DeployGate", {
      functionName: names.gateFunction,
      runtime: Runtime.NODEJS_24_X,
      handler: "index.handler",
      code: Code.fromInline(deployGateCode(DEPLOY_INTERVAL_MINUTES)),
      timeout: Duration.seconds(30),
      environment: { [GATE_PIPELINE_ENV]: names.pipeline, [GATE_STAGE_ENV]: gateStage },
    });
    gate.addToRolePolicy(new PolicyStatement({ actions: ["codepipeline:GetPipelineState", "codepipeline:ListActionExecutions"], resources: [pipeline.pipelineArn] }));
    gate.addToRolePolicy(
      new PolicyStatement({ actions: ["codepipeline:EnableStageTransition", "codepipeline:DisableStageTransition"], resources: [`${pipeline.pipelineArn}/${gateStage}`] }),
    );
    const target = new LambdaFunction(gate);
    new Rule(this, "DeployGateTick", { ruleName: names.gateTickRule, schedule: Schedule.rate(Duration.minutes(1)), targets: [target] });
    pipeline.onEvent("DeployGateStarted", {
      ruleName: names.gateStartedRule,
      eventPattern: { detailType: ["CodePipeline Stage Execution State Change"], detail: { stage: [gateStage], state: ["STARTED"] } },
      target,
    });
  }

  // セッションのイメージの段（docs/nd-factory/detail/pipeline.md の「セッションのイメージ」）。組み立てが要るかを見て、要るときだけ、
  // CPU ごとに組み立てて置き、1 つのタグにまとめ、反映の後に古いイメージを消す。要らなければ、組み立てと片付けの段を飛ばす。
  // 権限は、この置き場 1 つを読むことと、置く（組み立てとまとめ）か消す（片付け）ことだけにする。`distributed` は、準備が nd ランタイムに入れたイメージの名前
  private createSessionImageStages(s: Settings, repository: string, source: Artifact, distributed: string): Record<"check" | "build" | "prune", StageProps> {
    const names = pipelineResourceNames(s);
    const repositoryArn = this.ecrPublicArn(repository);
    const project = (step: ImageStep, id: string): PipelineProject => {
      // まとめ（publish）と片付け（prune）は Docker Hub を読まないので、認証情報を渡さない
      const builds = step === "arm64" || step === "amd64";
      const dockerHub = builds ? dockerHubVariables(s) : {};
      const made = new PipelineProject(this, id, {
        projectName: names.imageProjects[step],
        buildSpec: sessionImageBuildSpec(step, Object.keys(dockerHub).length > 0),
        environment: builds ? IMAGE_ENVIRONMENTS[step] : { ...BUILD_ENVIRONMENT, privileged: step !== "check" },
        environmentVariables: { [IMAGE_REPOSITORY_ENV]: { value: repository }, ...dockerHub },
        timeout: Duration.minutes(60),
      });
      if (step === "check") {
        made.addToRolePolicy(readImages(repositoryArn));
        return made;
      }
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
    });
    const check = new CodeBuildAction({
      actionName: "Check",
      project: project("check", "SessionImageCheckProject"),
      input: source,
      variablesNamespace: IMAGE_CHECK_NAMESPACE,
    });
    const prune = new CodeBuildAction({
      actionName: "Prune",
      project: project("prune", "SessionImagePruneProject"),
      input: source,
      environmentVariables: { [SESSION_IMAGE_ENV]: { value: distributed } },
    });
    // 組み立てが要ると出たときだけ段に入る。要らなければ段ごと飛ばし、CodeBuild を動かさない
    const whenNeeded = (name: string): Conditions => ({
      conditions: [
        {
          result: Result.SKIP,
          rules: [new StageRule({ name, provider: "VariableCheck", version: "1", configuration: { Variable: check.variable(IMAGE_BUILD_NEEDED), Value: "true", Operator: "EQ" } })],
        },
      ],
    });
    return {
      check: { stageName: "SessionImageCheck", actions: [check] },
      build: { stageName: "SessionImage", actions: [...builds, publish], beforeEntry: whenNeeded("BuildNeeded") },
      // 反映が済んでから消す。前の段で止まった実行は何も消さないので、配っている nd ランタイムが指すイメージが残る。
      // AWS の一時的な混雑で CodeBuild が始まらないことがあるので、失敗したら CodePipeline が 1 回だけやり直す（#3306）
      prune: {
        stageName: "SessionImagePrune",
        actions: [prune],
        beforeEntry: whenNeeded("PruneNeeded"),
        onFailure: { result: Result.RETRY, retryMode: RetryMode.FAILED_ACTIONS },
      },
    };
  }

  // ブラウザーの関数のイメージの段（docs/nd-factory/detail/pipeline.md の「ブラウザーの関数のイメージ」）。準備が合成した文脈から組み立てて置く。
  // 起点のブランチの Dockerfile を特権で動かすので、反映のプロジェクトでは組み立てず、このロールにはアプリ専用の置き場 1 つだけを許す
  private createBrowserImageStage(s: Settings, source: Artifact, assembly: Artifact): StageProps {
    const repository = imageRepositoryName(this, s);
    const project = new PipelineProject(this, "BrowserImageProject", {
      projectName: pipelineResourceNames(s).browserImageProject,
      buildSpec: BuildSpec.fromObject({
        version: "0.2",
        env: { shell: "bash" },
        phases: {
          install: { "runtime-versions": { nodejs: 22 }, commands: ['n "$(cat .node-version)"', "node --version"] },
          build: { commands: [`node infra/bin/connector-browser-image.ts "$CODEBUILD_SRC_DIR_${assembly.artifactName}/cdk.out" "$${BROWSER_IMAGE_REPOSITORY_ENV}"`] },
        },
      }),
      environment: IMAGE_ENVIRONMENTS.arm64,
      environmentVariables: { [BROWSER_IMAGE_REPOSITORY_ENV]: { value: repository } },
      timeout: Duration.minutes(30),
    });
    // 認証は資源を指定できない
    project.addToRolePolicy(new PolicyStatement({ actions: ["ecr:GetAuthorizationToken"], resources: ["*"] }));
    project.addToRolePolicy(
      new PolicyStatement({
        actions: [
          "ecr:DescribeRepositories",
          "ecr:ListImages",
          "ecr:BatchCheckLayerAvailability",
          "ecr:InitiateLayerUpload",
          "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload",
          "ecr:PutImage",
          "ecr:BatchGetImage",
        ],
        resources: [`arn:${this.partition}:ecr:${this.region}:${this.account}:repository/${repository}`],
      }),
    );
    return { stageName: "ConnectorBrowserImage", actions: [new CodeBuildAction({ actionName: "Publish", project, input: source, extraInputs: [assembly] })] };
  }

  private ecrPublicArn(repository: string): string {
    return `arn:${this.partition}:ecr-public::${this.account}:repository/${ecrPublicRepositoryName(repository)}`;
  }

  // 準備のプロジェクトと、その権限
  private createPrepareProject(s: Settings, appStack: string, guard: GuardConfig, settingsParam: StringParameter): PipelineProject {
    const claimTarget: ReleaseClaimTarget = { region: guard.region, account: guard.account, appStack, lookupRole: cdkRoleArn(guard, guard.qualifier, "lookup") };
    const repository = s.pipeline?.session_image?.repository;
    const prepareProject = new PipelineProject(this, "PrepareProject", {
      projectName: pipelineResourceNames(s).prepareProject,
      buildSpec: prepareBuildSpec(s, appStack),
      environment: BUILD_ENVIRONMENT,
      environmentVariables: { ...dockerHubVariables(s), ...(repository === undefined ? {} : { [IMAGE_REPOSITORY_ENV]: { value: repository } }), [RELEASE_CLAIM_ENV]: { value: this.toJsonString(claimTarget) } },
      timeout: Duration.minutes(30),
    });
    if (repository !== undefined) prepareProject.addToRolePolicy(readImages(this.ecrPublicArn(repository)));
    // 読むだけ: 設定のパラメーターと、差分のための lookup の役割
    prepareProject.addToRolePolicy(
      new PolicyStatement({ actions: ["ssm:GetParameter"], resources: [settingsParam.parameterArn] }),
    );
    prepareProject.addToRolePolicy(new PolicyStatement({ actions: ["sts:AssumeRole"], resources: [cdkRoleArn(guard, guard.qualifier, "lookup")] }));
    // Release Manifest の通し番号と dev の番号を取る。見えるのは取った番号の印だけで、書けるのは新しい印だけ
    const webBucket = webBucketArn(this.partition, appStack);
    prepareProject.addToRolePolicy(
      new PolicyStatement({ actions: ["s3:ListBucket"], resources: [webBucket], conditions: { StringEquals: { "s3:prefix": RELEASE_CLAIMS_PREFIX } } }),
    );
    prepareProject.addToRolePolicy(new PolicyStatement({ actions: ["s3:GetObject"], resources: [`${webBucket}/${RELEASE_CLAIMS_PREFIX}*`] }));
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
