import { MFA_CONTEXT } from "@nd-factory/contracts/rows/mfa";
import { SECRET_CONTEXT } from "@nd-factory/contracts/rows/secrets";
import type { Settings } from "@nd-factory/contracts/settings";
import { RemovalPolicy, type Stack } from "aws-cdk-lib";
import { AnyPrincipal, Effect, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { IFunction } from "aws-cdk-lib/aws-lambda";
import { Key } from "aws-cdk-lib/aws-kms";
import { cdkRoleArn } from "./naming.ts";
import { ServiceTable } from "./service-table.ts";

// シークレットの保管: 値を暗号化する専用の KMS の鍵と、暗号文を置く表 secrets（docs/nd-factory/detail/secrets.md の「保管」）。
// シークレットの暗号化は登録を受ける関数だけに、復号は、セッションへ値を渡すマシンの API の関数と、登録済みの値を本人へ見せる値の表示の関数だけに許し、両方を持つ関数を作らない。
// 同じ鍵で認証アプリのキーも暗号化する。用途が違うので、これを復号できる api-fn も、シークレットは復号できない（docs/nd-factory/mfa.md の「保存する行」）。
// 定期の処理は表の行を消せるが、鍵を使えない

export type SecretStore = { readonly key: Key; readonly table: ServiceTable };

/** 値を直に暗号化する対称の鍵を作る。使える関数は、呼ぶ側が関数の方針で決める */
export function addValueKey(stack: Stack, id: string, description: string): Key {
  // 鍵を失うと、控えも含めてすべての値を読めなくなるので、スタックを消しても残す
  const key = new Key(stack, id, {
    description,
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
  return key;
}

export function addSecretStore(stack: Stack, s: Settings): SecretStore {
  const key = addValueKey(stack, "SecretsKey", "利用者が登録したシークレットの値の暗号化");
  const table = new ServiceTable(stack, "DbSecrets", { purpose: "secrets", names: s });
  return { key, table };
}

// 登録を受ける関数には、値の暗号化だけを許す。復号を許さないので、この関数を乗っ取られても登録済みの値は読めない。
// 4 KB を超える値は AWS Encryption SDK でデータキーに包むので、データキーを作る GenerateDataKey も許す（平文のデータキーを返すが、
// 包んだデータキーの復号は許さないので、登録済みの値は読めないまま）
export function grantSecretEncrypt(fn: IFunction, key: Key): void {
  grantSecretKey(fn, key, ["kms:Encrypt", "kms:GenerateDataKey"]);
}

// セッションへ値を渡す関数には、値の復号と、表 secrets の読み取りだけを許す
export function grantSecretDelivery(fn: IFunction, { key, table }: SecretStore): void {
  grantSecretKey(fn, key, ["kms:Decrypt"]);
  fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:Query"], resources: [table.table.tableArn] }));
}

// 登録済みの値を本人へ見せる関数には、値の復号と、表 secrets の 1 行の読み取りだけを許す（docs/nd-factory/secret-view.md の「値の表示の関数」）
export function grantSecretView(fn: IFunction, { key, table }: SecretStore): void {
  grantSecretKey(fn, key, ["kms:Decrypt"]);
  fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem"], resources: [table.table.tableArn] }));
}

// 多要素認証の操作を受ける関数には、認証アプリのキーの暗号化と復号だけを許す
export function grantMfaKeys(fn: IFunction, key: Key): void {
  grantSecretKey(fn, key, ["kms:Encrypt", "kms:Decrypt"], MFA_CONTEXT.purpose);
}

// 定期の処理には、移したかアーカイブしたプロジェクトの行を探して消すための、表 secrets の読み出しと行の削除だけを許す。鍵は使わせない
export function grantSecretPurge(fn: IFunction, { table }: SecretStore): void {
  fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Scan", "dynamodb:DeleteItem"], resources: [table.table.tableArn] }));
}

type SecretKeyAction = "kms:Encrypt" | "kms:GenerateDataKey" | "kms:Decrypt";
const grantSecretKey = (fn: IFunction, key: Key, actions: readonly SecretKeyAction[], purpose: string = SECRET_CONTEXT.purpose): void =>
  void fn.addToRolePolicy(
    new PolicyStatement({
      actions: [...actions],
      resources: [key.keyArn],
      conditions: { StringEquals: { "kms:EncryptionContext:purpose": purpose } },
    }),
  );
