import { AWS_AUDIENCE, type CloudName } from "@nd-factory/contracts/cloud-federation";

// 利用者が自分のクラウドに 1 回作る信頼の設定のコマンド（docs/nd-factory/detail/secrets.md の「利用者の手順」）。
// 発行者の URL と、プロジェクトの sub を埋めて出す。<…> は利用者が置き換える

type Trust = { readonly issuer: string; readonly subject: string };

// プール・プロバイダ・ロールに付ける名前の例
const NAME = "nd-factory";

// Google Cloud で連携に要る API。sts はセッションの中で証明を替えるときに初めて使うので、gcloud が有効にするかを聞く機会が無い。
// iamcredentials はサービスアカウントを使うときだけ要る
const GCP_SERVICES = ["iam", "sts", "iamcredentials", "cloudresourcemanager"].map((name) => `${name}.googleapis.com`);

function awsCommands({ issuer, subject }: Trust): string[] {
  const provider = issuer.replace("https://", "");
  const policy = {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Federated: `arn:aws:iam::<ACCOUNT_ID>:oidc-provider/${provider}` },
        Action: "sts:AssumeRoleWithWebIdentity",
        Condition: { StringEquals: { [`${provider}:aud`]: AWS_AUDIENCE, [`${provider}:sub`]: subject } },
      },
    ],
  };
  return [
    `aws iam create-open-id-connect-provider --url "${issuer}" --client-id-list ${AWS_AUDIENCE}`,
    `cat > trust.json <<'EOF'\n${JSON.stringify(policy, null, 2)}\nEOF\naws iam create-role --role-name ${NAME} --assume-role-policy-document file://trust.json --query Role.Arn --output text`,
    `aws iam attach-role-policy --role-name ${NAME} --policy-arn arn:aws:iam::aws:policy/ReadOnlyAccess`,
  ];
}

function gcpCommands({ issuer, subject }: Trust): string[] {
  const place = `--location=global --workload-identity-pool=${NAME}`;
  return [
    `gcloud services enable ${GCP_SERVICES.join(" ")} --project=<PROJECT_ID>`,
    `gcloud iam workload-identity-pools create ${NAME} --location=global`,
    [
      `gcloud iam workload-identity-pools providers create-oidc ${NAME} ${place}`,
      `--issuer-uri="${issuer}"`,
      `--attribute-mapping="google.subject=assertion.sub,attribute.user_id=assertion.user_id"`,
      `--attribute-condition="assertion.sub == '${subject}'"`,
    ].join(" \\\n  "),
    [
      "gcloud projects add-iam-policy-binding <PROJECT_ID> --role=roles/viewer",
      `--member="principal://iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/${NAME}/subject/${subject}"`,
    ].join(" \\\n  "),
    `echo "//iam.googleapis.com/$(gcloud iam workload-identity-pools providers describe ${NAME} ${place} --format='value(name)')"`,
  ];
}

export const CLOUD_COMMANDS: Readonly<Record<CloudName, (trust: Trust) => string[]>> = { aws: awsCommands, gcp: gcpCommands };
