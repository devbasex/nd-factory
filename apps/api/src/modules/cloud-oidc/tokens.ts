import { AWS_AUDIENCE, GCP_TOKEN_FILE } from "@nd-factory/contracts/cloud-federation";
import type { CloudTokens } from "@nd-factory/contracts/machine-endpoint";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import type { Clock } from "@nd-factory/core/clock";
import { type Id, newId } from "@nd-factory/core/ids";
import { signIdToken } from "../oidc-signing/id-token.ts";
import type { SignerPort } from "../oidc-signing/ports.ts";
import type { CloudSigningConfig } from "./config.ts";

// クラウドの 1 時間の証明を作る（docs/nd-factory/detail/secrets.md の「証明の中身と期限」）。だれに出すかは、呼び手が照らし終えている

const TOKEN_TTL_SECONDS = 3600;

export type CloudSigner = { readonly config: CloudSigningConfig; readonly signer: SignerPort };
export type CloudTokenOwner = { readonly teamId: string; readonly projectId: string; readonly userId: string; readonly sessionId: CloudSessionId };
type CloudSessionId = NonNullable<CloudTokens["aws"]>["session_name"];
type CloudSettings = NonNullable<ProjectRow["cloud_federation"]>;

/** 証明の sub。チームの ID を含めるので、プロジェクトを移した先のチームの証明は、前のチームの信頼の設定を通らない */
export const cloudSubject = (teamId: string, projectId: string): string => `${teamId}:${projectId}`;

// Google Cloud の CLI と SDK が読む、外部アカウントの設定
function externalAccount({ provider, service_account }: NonNullable<CloudSettings["gcp"]>): string {
  return JSON.stringify({
    type: "external_account",
    audience: provider,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    // eslint-disable-next-line no-restricted-syntax -- Google の端点の URL。この製品の経路ではない
    token_url: "https://sts.googleapis.com/v1/token",
    credential_source: { file: GCP_TOKEN_FILE, format: { type: "text" } },
    // eslint-disable-next-line no-restricted-syntax -- Google の端点の URL。この製品の経路ではない
    ...(service_account === undefined ? {} : { service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${service_account}:generateAccessToken` }),
  });
}

/** 渡した設定のクラウドごとに、証明を 1 つずつ作る。署名できなければ投げる（要求全体の 503） */
export async function createCloudTokens({ config, signer }: CloudSigner, clock: Clock, owner: CloudTokenOwner, { aws, gcp }: Pick<CloudSettings, "aws" | "gcp">): Promise<{ readonly tokens: CloudTokens; readonly tokenIds: readonly Id<"clt">[] }> {
  const iat = Math.floor(clock.epochMs() / 1000);
  const exp = iat + TOKEN_TTL_SECONDS;
  const tokenIds: Id<"clt">[] = [];
  const tokenFor = (aud: string): Promise<string> => {
    const jti = newId("clt", clock);
    tokenIds.push(jti);
    const ids = { team_id: owner.teamId, project_id: owner.projectId, user_id: owner.userId, session_id: owner.sessionId };
    return signIdToken({ iss: config.issuer, sub: cloudSubject(owner.teamId, owner.projectId), aud, iat, nbf: iat, exp, jti, ...ids }, signer, config.activeSlot);
  };
  const [awsToken, gcpToken] = await Promise.all([aws && tokenFor(AWS_AUDIENCE), gcp && tokenFor(gcp.provider)]);
  return {
    tokens: {
      expires_at: new Date(exp * 1000).toISOString(),
      ...(aws === undefined || awsToken === undefined ? {} : { aws: { token: awsToken, role_arn: aws.role_arn, session_name: owner.sessionId } }),
      ...(gcp === undefined || gcpToken === undefined ? {} : { gcp: { token: gcpToken, credentials: externalAccount(gcp) } }),
    },
    tokenIds,
  };
}
