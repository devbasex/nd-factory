import type { Settings } from "@nd-factory/contracts/settings";
import { RemovalPolicy, type Stack } from "aws-cdk-lib";
import { AnyPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Key } from "aws-cdk-lib/aws-kms";
import { cdkRoleArn } from "./naming.ts";
import { ServiceTable } from "./service-table.ts";

// シークレットの保管: 値を暗号化する専用の KMS の鍵と、暗号文を置く表 secrets（docs/nd-factory/detail/secrets.md の「保管」）。
// 関数へは権限をまだ与えない。暗号化と復号の権限は、それを使う操作と同じ変更で足す

export function addSecretStore(stack: Stack, s: Settings): void {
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
  new ServiceTable(stack, "DbSecrets", { purpose: "secrets", names: s });
}
