import { SECRET_CONTEXT } from "@nd-factory/contracts/rows/secrets";
import type { Settings } from "@nd-factory/contracts/settings";
import { RemovalPolicy, type Stack } from "aws-cdk-lib";
import { AnyPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { IFunction } from "aws-cdk-lib/aws-lambda";
import { Key } from "aws-cdk-lib/aws-kms";
import { cdkRoleArn } from "./naming.ts";
import { ServiceTable } from "./service-table.ts";

// シークレットの保管: 値を暗号化する専用の KMS の鍵と、暗号文を置く表 secrets（docs/nd-factory/detail/secrets.md の「保管」）。
// 復号の権限はどの関数にもまだ無い。値をコンテナへ渡す操作と同じ変更で足す

export function addSecretStore(stack: Stack, s: Settings): { readonly key: Key; readonly table: ServiceTable } {
  // 鍵を失うと、控えも含めてすべての値を読めなくなるので、スタックを消しても残す
  const key = new Key(stack, "SecretsKey", {
    description: "利用者が登録したシークレットの値の暗号化",
    enableKeyRotation: true,
    removalPolicy: RemovalPolicy.RETAIN,
  });
  // 反映は人を待たずに進むので、CloudFormation の実行のロールが鍵を消す・止めるのを鍵の側で拒む。
  // ロールは条件の名前で指す。Principal に書くと、ロールが無いと鍵を作れず、ロールを作り直すと拒否が外れる
  const qualifier = stack.synthesizer.bootstrapQualifier;
  if (qualifier === undefined) throw new Error("スタックの合成に bootstrap の qualifier が無い");
  key.addToResourcePolicy(
    new PolicyStatement({
      effect: Effect.DENY,
      principals: [new AnyPrincipal()],
      actions: ["kms:ScheduleKeyDeletion", "kms:DisableKey"],
      resources: ["*"],
      conditions: { ArnEquals: { "aws:PrincipalArn": cdkRoleArn(stack, qualifier, "cfn-exec") } },
    }),
  );
  const table = new ServiceTable(stack, "DbSecrets", { purpose: "secrets", names: s });
  return { key, table };
}

// 登録を受ける関数には、値の暗号化だけを許す。復号を許さないので、この関数を乗っ取られても登録済みの値は読めない
export function grantSecretEncrypt(fn: IFunction, key: Key): void {
  fn.addToRolePolicy(
    new PolicyStatement({
      actions: ["kms:Encrypt"],
      resources: [key.keyArn],
      conditions: { StringEquals: { "kms:EncryptionContext:purpose": SECRET_CONTEXT.purpose } },
    }),
  );
}
