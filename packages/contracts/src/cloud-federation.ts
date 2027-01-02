import { z } from "zod";

// クラウドの連携（docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）で、プロジェクトの設定とマシンへの受け渡しが使う値。どれも秘密でない

export const cloudName = z.enum(["aws", "gcp"]);
export type CloudName = z.infer<typeof cloudName>;

// IAM のロールの ARN。名前の前にパスを持てる。証明の対象者（AWS_AUDIENCE）は標準のリージョンの値なので、ほかのパーティションは受けない
export const awsRoleArn = z.string().max(600).regex(/^arn:aws:iam::\d{12}:role\/(?:[\x21-\x7e]+\/)?[\w+=,.@-]{1,64}$/);
// Workload Identity のプロバイダの名前。そのまま証明の対象者にする
export const gcpProvider = z.string().max(300).regex(/^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/);
// なりすますサービスアカウント。URL に入れるので、メールアドレスの形を絞る
export const gcpServiceAccount = z.string().max(254).regex(/^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/);
// Google Cloud のプロジェクトの ID。古いものは、前に「<ドメイン>:」が付く
export const gcpProjectId = z.string().regex(/^(?:[a-z0-9.-]{1,253}:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/);

// AWS の STS が受ける証明の対象者
export const AWS_AUDIENCE = "sts.amazonaws.com";
// コンテナの中で、Google Cloud の証明を置くファイル。外部アカウントの設定がこのパスを指す
export const GCP_TOKEN_FILE = "/run/nd-secrets/cloud/gcp-token";
// 連携が渡す環境変数。同じ名前のシークレットを渡すセッションには、そのクラウドの証明を出さない
export const CLOUD_ENV_NAMES: Readonly<Record<CloudName, readonly string[]>> = {
  aws: ["AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_SESSION_NAME"],
  gcp: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"],
};
