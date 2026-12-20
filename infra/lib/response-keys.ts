import type { Settings } from "@nd-factory/contracts/settings";
import { CfnOutput, CfnParameter, Fn, RemovalPolicy, type Stack } from "aws-cdk-lib";
import { AnyPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Key, KeySpec, KeyUsage } from "aws-cdk-lib/aws-kms";
import type { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { deployRoleName } from "./naming.ts";
import { CHAIN_PARAMETER, DISTRIBUTION_KEY_OUTPUT, RELEASE_PARAMETER, RESPONSE_KEY_OUTPUT } from "./response-key-chain.ts";

// 応答の署名の KMS の鍵と、関数へ渡す値（docs/nd-factory/detail/machine-security.md の「応答の署名を始める」）。
// 応答キーの証明は、反映のステージ（response-key-chain.ts）が作ってパラメーターで渡す。既定は空で、空の間は API が署名しない。
// 証明できるのは反映のステージの役割だけなので、反映のパイプラインがある設置だけが持つ

const SIGN = ["kms:Sign", "kms:GetPublicKey"];

export function addResponseKeys(stack: Stack, s: Settings, fns: { machine: readonly NodejsFunction[]; user: NodejsFunction }): void {
  if (!s.pipeline) return;
  // 消えると、マシンが固定した配布キーを使えなくなり、すべての登録がやり直しになるので、スタックを消しても残す
  const key = (id: string, description: string) =>
    new Key(stack, id, { description, keySpec: KeySpec.ECC_NIST_P256, keyUsage: KeyUsage.SIGN_VERIFY, removalPolicy: RemovalPolicy.RETAIN });
  const distributionKey = key("DistributionKey", "配布キー。反映のステージが応答キーを証明する");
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
  distributionKey.addToResourcePolicy(allowDeployRole(SIGN));
  // 権限の境界は、この設置のタグの鍵への署名をアプリのロールに許すので、配布キーの側で拒む
  distributionKey.addToResourcePolicy(
    new PolicyStatement({
      effect: Effect.DENY,
      principals: [new AnyPrincipal()],
      actions: ["kms:Sign"],
      resources: ["*"],
      conditions: { ArnNotEquals: { "aws:PrincipalArn": deployRole } },
    }),
  );
  // 証明には応答キーの公開鍵が要る。署名は許さない
  responseKey.addToResourcePolicy(allowDeployRole(["kms:GetPublicKey"]));
  for (const fn of fns.machine) fn.addToRolePolicy(new PolicyStatement({ actions: SIGN, resources: [responseKey.keyArn] }));

  const given = (id: string, description: string) => new CfnParameter(stack, id, { type: "String", default: "", allowedPattern: "[A-Za-z0-9_.,-]*", description });
  const chain = given(CHAIN_PARAMETER, "応答キーの証明。反映のステージが渡す。空なら API は応答に署名しない");
  // <版>,<配布キーで署名したマニフェスト>（runtime-release.ts）。api-fn の環境変数は上限に近いので、版だけを渡す
  const release = given(RELEASE_PARAMETER, "配る nd ランタイムの版と、署名したマニフェスト。反映のステージが渡す。空なら API は更新を勧めない");
  for (const fn of fns.machine) fn.addEnvironment("ND_RUNTIME_RELEASE", release.valueAsString);
  fns.user.addEnvironment("ND_RUNTIME_RELEASE", Fn.select(0, Fn.split(",", release.valueAsString)));
  for (const fn of fns.machine) fn.addEnvironment("RESPONSE_KEY_ARN", responseKey.keyArn);
  for (const fn of [...fns.machine, fns.user]) fn.addEnvironment("RESPONSE_KEY_CHAIN", chain.valueAsString);
  new CfnOutput(stack, DISTRIBUTION_KEY_OUTPUT, { value: distributionKey.keyArn });
  new CfnOutput(stack, RESPONSE_KEY_OUTPUT, { value: responseKey.keyArn });
}
