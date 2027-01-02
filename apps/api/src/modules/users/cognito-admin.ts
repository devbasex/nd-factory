// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 利用者プールの管理の呼び出しのポートの中身は Cognito の SDK を直に使う（#4 の詳細設計。横断の部品に Cognito の呼び出しは無い）
import {
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
  type CognitoIdentityProviderClientConfig,
} from "@aws-sdk/client-cognito-identity-provider";
import { HOSTED_DOMAIN_ATTRIBUTE } from "@nd-factory/contracts/api-env";
import { hostedDomain } from "@nd-factory/contracts/rows/users";
import type { CognitoAdmin, CognitoAdminUser } from "@nd-factory/core/auth";
import type { Logger } from "@nd-factory/core/log";

// Cognito の利用者プールの管理の呼び出し 3 つ（AdminGetUser・AdminUserGlobalSignOut・AdminDeleteUser）を、
// core の CognitoAdmin のポートへ包む。ポートの型は core が持つ（認証が使う）

export type CognitoClientOptions = {
  region: string;
  // 送りの層。単体テストが擬似の網を差し込むための引数
  requestHandler?: CognitoIdentityProviderClientConfig["requestHandler"];
};

// 連携の解除が使うクライアント。次の 2 つを切る（遅れて届いた古い要求が、作り直された Cognito の利用者に作用しないため）。
// - SDK の自動の再試行（maxAttempts: 1）。サインアウトと削除は 1 回ずつだけ送る。打ち直しの判断は、実行のリースを引き継いだ要求が
//   AdminGetUser から読み直した後にだけ行う
// - SDK の時計の補正（disableClockSkewCorrection: true）。署名の時刻を Date.now()（リースの期限と同じ時計）で数える。
//   補正が効くと、応答の Date へ時刻をずらして署名し、署名の有効期間（5 分）の数え始めが動く
export function createCognitoClient(opts: CognitoClientOptions): CognitoIdentityProviderClient {
  return new CognitoIdentityProviderClient({
    region: opts.region,
    maxAttempts: 1,
    disableClockSkewCorrection: true,
    ...(opts.requestHandler === undefined ? {} : { requestHandler: opts.requestHandler }),
  });
}

const USER_NOT_FOUND = "UserNotFoundException";

function errorName(e: unknown): string {
  return e instanceof Error && e.name !== "" ? e.name : "unknown";
}

// 属性 identities は JSON の文字列（IdP の名前と IdP の利用者の ID を持つ組の配列）
function parseIdentities(value: string | undefined): CognitoAdminUser["identities"] {
  if (value === undefined) return [];
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error("属性 identities が配列でない");
  return parsed.map((item: unknown) => {
    const { providerName, userId } = (item ?? {}) as Record<string, unknown>;
    if (typeof providerName !== "string" || typeof userId !== "string") throw new Error("属性 identities の要素の形が違う");
    return { providerName, userId };
  });
}

export function createCognitoAdmin(client: CognitoIdentityProviderClient, userPoolId: string, log?: Logger): CognitoAdmin {
  // 失敗は呼び出しの名前と失敗の名前だけを warn に出して投げ直す（応答の本文と username は出さない）。
  // 利用者が無い（UserNotFoundException）は呼び手が済んだものとして扱うため出さない
  async function call<T>(name: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      if (errorName(e) !== USER_NOT_FOUND) log?.warn("Cognito の呼び出しに失敗した", { call: name, error_name: errorName(e) });
      throw e;
    }
  }

  return {
    async getUser(username) {
      let out;
      try {
        out = await call("AdminGetUser", () => client.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: username })));
      } catch (e) {
        if (errorName(e) === USER_NOT_FOUND) return null;
        throw e;
      }
      const attrs = new Map((out.UserAttributes ?? []).map((a) => [a.Name, a.Value] as const));
      const sub = attrs.get("sub");
      if (sub === undefined || sub === "") throw new Error("利用者の属性 sub が無い");
      // 表示の初めの値にだけ使うので、形の合わない値でサインインを止めず、無いものとして扱う
      const domain = hostedDomain.safeParse(attrs.get(`custom:${HOSTED_DOMAIN_ATTRIBUTE}`));
      return {
        sub,
        identities: parseIdentities(attrs.get("identities")),
        email: attrs.get("email") ?? null,
        emailVerified: attrs.get("email_verified") === "true",
        ...(domain.success ? { hostedDomain: domain.data } : {}),
      };
    },

    async globalSignOut(username) {
      await call("AdminUserGlobalSignOut", () => client.send(new AdminUserGlobalSignOutCommand({ UserPoolId: userPoolId, Username: username })));
    },

    async deleteUser(username) {
      await call("AdminDeleteUser", () => client.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username })));
    },
  };
}
