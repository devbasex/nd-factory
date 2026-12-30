import { type SecretRef, SECRET_CONTEXT } from "@nd-factory/contracts/rows/secrets";
import type { Settings } from "@nd-factory/contracts/settings";
import type { Stack } from "aws-cdk-lib";
import { CfnOIDCProvider, PolicyStatement, Role, WebIdentityPrincipal } from "aws-cdk-lib/aws-iam";
import { addDiagnosisFunction } from "./diagnosis-function.ts";
import { TAG_KEYS, pipelineResourceNames } from "./naming.ts";

// 確認のロール: オーガナイザーのセッションが、反映の結果とシークレットの鍵の文脈の効きを確かめる（docs/nd-factory/detail/pipeline.md の
// 「確認のロール」）。起点のブランチの変更だけで権限を広げられないよう、人が反映するパイプラインのスタックに置く

// 1 時間の証明の aud。AWS の汎用の OIDC の既定の値
const AUDIENCE = "sts.amazonaws.com";

// KMS の確かめだけに使う 2 つの行。置き場が ID の形（<種類の頭>_<UUIDv7>）でないので、利用者のシークレットの文脈と重ならない。
// 2 つとも許すのは、違う行での復号を断るのが IAM でなく KMS だと見分けるためである
export const CHECK_SECRETS = [
  { holder_id: "check", secret_id: "row-a" },
  { holder_id: "check", secret_id: "row-b" },
] as const satisfies readonly SecretRef[];

type CheckRoleSettings = NonNullable<NonNullable<Settings["pipeline"]>["check_role"]>;

export function addCheckRole(stack: Stack, s: Settings, { issuer_url, subject }: CheckRoleSettings, appStack: string): void {
  const names = pipelineResourceNames(s);
  const arn = (service: string, resource: string) => `arn:${stack.partition}:${service}:${stack.region}:${stack.account}:${resource}`;
  const provider = new CfnOIDCProvider(stack, "CheckIssuer", { url: issuer_url, clientIdList: [AUDIENCE] });
  const issuer = issuer_url.replace("https://", "");
  const role = new Role(stack, "CheckRole", {
    roleName: names.checkRole,
    assumedBy: new WebIdentityPrincipal(provider.ref, { StringEquals: { [`${issuer}:aud`]: AUDIENCE, [`${issuer}:sub`]: subject } }),
  });
  role.addToPolicy(
    new PolicyStatement({
      actions: ["codepipeline:GetPipelineState", "codepipeline:ListActionExecutions", "codepipeline:ListPipelineExecutions"],
      resources: [arn("codepipeline", names.pipeline)],
    }),
  );
  // 準備と反映の記録だけ（ロググループの名前はプロジェクトと同じ。log-groups.ts）。アプリの関数のログは、ほかのチームの ID を含むので許さない
  role.addToPolicy(
    new PolicyStatement({
      actions: ["logs:FilterLogEvents"],
      resources: [names.prepareProject, names.deployProject].map((project) => arn("logs", `log-group:${project}:*`)),
    }),
  );
  // シークレットの鍵の ID を引く。値とテンプレートは読めない
  role.addToPolicy(
    new PolicyStatement({ actions: ["cloudformation:ListStackResources"], resources: [arn("cloudformation", `stack/${appStack}/*`)] }),
  );
  // 鍵は名前で限れないので、この設置のタグと、確かめ専用の行の文脈で限る
  const [prefixKey, envKey] = TAG_KEYS;
  role.addToPolicy(
    new PolicyStatement({
      actions: ["kms:Encrypt", "kms:Decrypt"],
      resources: [arn("kms", "key/*")],
      conditions: {
        StringEquals: {
          [`aws:ResourceTag/${prefixKey}`]: s.prefix,
          [`aws:ResourceTag/${envKey}`]: s.environment,
          "kms:EncryptionContext:purpose": SECRET_CONTEXT.purpose,
          "kms:EncryptionContext:holder_id": CHECK_SECRETS[0].holder_id,
          "kms:EncryptionContext:secret_id": CHECK_SECRETS.map((row) => row.secret_id),
        },
      },
    }),
  );
  // アプリの関数のログは、決まった集計だけを返す診断の関数を通して読む。本文を読める関数なので、環境の種類が無い設定でも作らない
  if (s.environment_kind === "development") {
    const diagnosis = addDiagnosisFunction(stack, s, appStack);
    role.addToPolicy(new PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [diagnosis.functionArn] }));
    // 急ぎの反映（tools/checks/src/deploy-now.ts）。入口を直に開ける権限は渡さず、理由を残すまとめの関数を通す。本番の環境では渡さない
    role.addToPolicy(new PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [arn("lambda", `function:${names.gateFunction}`)] }));
  }
}
