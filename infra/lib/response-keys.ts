import { API_ENV_NAMES, RESPONSE_CHAIN_OBJECT_KEY } from "@nd-factory/contracts/api-env";
import { RELEASES_PREFIX } from "@nd-factory/contracts/release-files";
import type { Settings } from "@nd-factory/contracts/settings";
import { CfnCondition, CfnOutput, CfnParameter, Fn, RemovalPolicy, type Stack } from "aws-cdk-lib";
import { AnyPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Key, KeySpec, KeyUsage } from "aws-cdk-lib/aws-kms";
import type { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import type { IBucket } from "aws-cdk-lib/aws-s3";
import { BucketDeployment, CacheControl, Source } from "aws-cdk-lib/aws-s3-deployment";
import { deployRoleName } from "./naming.ts";
import { CHAIN_PARAMETER, CHANNEL_PARAMETER, CHANNEL_RUNTIME_PARAMETER, DISTRIBUTION_KEY_OUTPUT, PREVIOUS_DISTRIBUTION_KEY_OUTPUT, RELEASE_PARAMETER, RESPONSE_KEY_OUTPUT, WEB_BUCKET_OUTPUT } from "./response-key-chain.ts";

// 応答の署名の KMS の鍵と、関数へ渡す値（docs/nd-factory/detail/machine-security.md の「応答の署名を始める」と「配布キーを替える」）。
// 応答キーの証明と切り替えの宣言は、反映のステージ（response-key-chain.ts）が作ってパラメーターで渡す。既定は空で、空の間は API が署名しない。
// 証明できるのは反映のステージの役割だけなので、反映のパイプラインがある設置だけが持つ。
// 配布キーは設定の pipeline.distribution_key_generation の世代ごとに作り、前の世代の鍵もスタックに残す（宣言には両方の鍵の署名が要る）

const SIGN = ["kms:Sign", "kms:GetPublicKey"];

// 世代 1 の論理 ID は世代を持つ前と同じにする。変わると鍵が作り直され、固定したマシンがすべて登録のやり直しになる
const distributionKeyId = (generation: number) => (generation === 1 ? "DistributionKey" : `DistributionKey${generation}`);

export function addResponseKeys(stack: Stack, s: Settings, fns: { machine: readonly NodejsFunction[]; user: NodejsFunction }, chainBucket: IBucket): void {
  if (!s.pipeline) return;
  // 消えると、マシンが固定した配布キーを使えなくなり、すべての登録がやり直しになるので、スタックを消しても残す
  const key = (id: string, description: string) =>
    new Key(stack, id, { description, keySpec: KeySpec.ECC_NIST_P256, keyUsage: KeyUsage.SIGN_VERIFY, removalPolicy: RemovalPolicy.RETAIN });
  const generation = s.pipeline.distribution_key_generation ?? 1;
  const distributionKey = key(distributionKeyId(generation), "配布キー。反映のステージが応答キーを証明する");
  const previousKey = generation > 1 ? key(distributionKeyId(generation - 1), "前の世代の配布キー。反映のステージが切り替えの宣言に署名する") : undefined;
  const responseKey = key("ResponseKey", "応答キー。マシンの API が短命キーを証明する");

  // 鍵の ID は、先に反映するパイプラインのスタックから分からないので、反映のステージの役割への許可は鍵の側に書く。
  // 役割は条件の名前で指す。Principal に書くと、役割が無いと鍵を作れず、役割を作り直すと許可が外れる
  const deployRole = `arn:${stack.partition}:iam::${stack.account}:role/${deployRoleName(s, stack.region)}`;
  const allowDeployRole = (actions: string[]) =>
    new PolicyStatement({
      principals: [new AnyPrincipal()],
      actions,
      resources: ["*"],
      conditions: { StringEquals: { "kms:CallerAccount": stack.account }, ArnEquals: { "aws:PrincipalArn": deployRole } },
    });
  for (const distribution of [distributionKey, ...(previousKey === undefined ? [] : [previousKey])]) {
    distribution.addToResourcePolicy(allowDeployRole(SIGN));
    // 権限の境界は、この設置のタグの鍵への署名をアプリのロールに許すので、配布キーの側で拒む
    distribution.addToResourcePolicy(
      new PolicyStatement({
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions: ["kms:Sign"],
        resources: ["*"],
        conditions: { ArnNotEquals: { "aws:PrincipalArn": deployRole } },
      }),
    );
  }
  // 証明には応答キーの公開鍵が要る。署名は許さない
  responseKey.addToResourcePolicy(allowDeployRole(["kms:GetPublicKey"]));
  for (const fn of fns.machine) fn.addToRolePolicy(new PolicyStatement({ actions: SIGN, resources: [responseKey.keyArn] }));

  const given = (id: string, description: string) => new CfnParameter(stack, id, { type: "String", default: "", allowedPattern: "[A-Za-z0-9_.,-]*", description });
  const chain = given(CHAIN_PARAMETER, "応答キーの証明と、配布キーの切り替えの宣言。反映のステージが渡す。空なら API は応答に署名しない");
  // <版>,<配布キーで署名したマニフェスト>（runtime-release.ts）。api-fn の環境変数は上限に近いので、版だけを渡す
  const release = given(RELEASE_PARAMETER, "配る nd ランタイムの版と、署名したマニフェスト。反映のステージが渡す。空なら API は更新を勧めない");
  for (const fn of fns.machine) fn.addEnvironment("ND_RUNTIME_RELEASE", release.valueAsString);
  fns.user.addEnvironment("ND_RUNTIME_RELEASE", Fn.select(0, Fn.split(",", release.valueAsString)));
  for (const fn of fns.machine) fn.addEnvironment("RESPONSE_KEY_ARN", responseKey.keyArn);
  // 関数の環境変数の上限（合計 4 KB）に宣言は収まらないので、環境変数へは先頭の応答キーの証明だけを渡す
  for (const fn of [...fns.machine, fns.user]) fn.addEnvironment("RESPONSE_KEY_CHAIN", Fn.select(0, Fn.split(",", chain.valueAsString)));
  // 宣言は値ごとオブジェクトに置き、署名するマシンの API の関数が読む。関数より先に置き、新しい証明で古い宣言を読まないようにする
  const declarations = new BucketDeployment(stack, "ResponseChainDeployment", {
    sources: [Source.data(RESPONSE_CHAIN_OBJECT_KEY, chain.valueAsString)],
    destinationBucket: chainBucket,
    prune: false,
    cacheControl: [CacheControl.noCache()],
  });
  for (const fn of fns.machine) {
    fn.addEnvironment(API_ENV_NAMES.responseChainBucket, chainBucket.bucketName);
    fn.addToRolePolicy(new PolicyStatement({ actions: ["s3:GetObject"], resources: [chainBucket.arnForObjects(RESPONSE_CHAIN_OBJECT_KEY)] }));
    fn.node.addDependency(declarations);
  }
  // dev のチャンネルの指し先と、Release Manifest の置き場（release-manifest.ts）。関数へは、通し番号とその nd ランタイムの版を
  // 1 つの値で渡す。どの PC に渡すかは API が決める（apps/api の runtime-updates.ts）。出力には、値があるときだけ載せる
  const channel = new CfnParameter(stack, CHANNEL_PARAMETER, { type: "String", default: "", allowedPattern: "[0-9]*", description: "dev のチャンネルが指す Release Manifest の通し番号。反映のステージが渡す" });
  const channelRuntime = given(CHANNEL_RUNTIME_PARAMETER, "dev のチャンネルが指す Release Manifest の、nd ランタイムの版。反映のステージが渡す。空なら API は Release Manifest を渡さない");
  for (const fn of [...fns.machine, fns.user]) fn.addEnvironment(API_ENV_NAMES.releaseChannelDev, Fn.join(",", [channel.valueAsString, channelRuntime.valueAsString]));
  const pointed = new CfnCondition(stack, "HasReleaseChannelDev", { expression: Fn.conditionNot(Fn.conditionEquals(channel.valueAsString, "")) });
  new CfnOutput(stack, "ReleaseChannelDevSequence", { value: channel.valueAsString, condition: pointed });
  new CfnOutput(stack, WEB_BUCKET_OUTPUT, { value: chainBucket.bucketName });
  new CfnOutput(stack, DISTRIBUTION_KEY_OUTPUT, { value: distributionKey.keyArn });
  if (previousKey !== undefined) new CfnOutput(stack, PREVIOUS_DISTRIBUTION_KEY_OUTPUT, { value: previousKey.keyArn });
  new CfnOutput(stack, RESPONSE_KEY_OUTPUT, { value: responseKey.keyArn });
}

/**
 * フロントの古い版のファイルを消す関数に、いま配っている 2 つのマニフェスト（踏み台の版と、dev のチャンネルの指し先）を渡す。
 * どちらの配布物も今の版のファイルとは限らないので、関数は指されたものを残す
 */
export function passReleasesTo(stack: Stack, fn: NodejsFunction, webBucket: IBucket): void {
  const given = (id: string) => stack.node.tryFindChild(id) as CfnParameter | undefined;
  const [release, channel] = [given(RELEASE_PARAMETER), given(CHANNEL_PARAMETER)];
  if (release === undefined || channel === undefined) return;
  fn.addEnvironment("ND_RUNTIME_RELEASE", release.valueAsString);
  fn.addEnvironment(API_ENV_NAMES.releaseChannelDev, channel.valueAsString);
  fn.addToRolePolicy(new PolicyStatement({ actions: ["s3:GetObject"], resources: [webBucket.arnForObjects(`${RELEASES_PREFIX}*.jws`)] }));
}
