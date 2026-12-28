import { Match } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE_SETTINGS, GOOGLE_CLIENT_ID, withClientId } from "../support.ts";
import { LOGIN_DOMAIN, type Built, build, onlyResource } from "./support.ts";

describe("AppStack のログイン（client_id なし）", () => {
  let built: Built;
  beforeAll(() => {
    built = build(BASE_SETTINGS);
  });

  it("Google の IdP を作らず、アプリのクライアントは利用者プールの直のログインだけ", () => {
    built.template.resourceCountIs("AWS::Cognito::UserPoolIdentityProvider", 0);
    built.template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      SupportedIdentityProviders: ["COGNITO"],
      AllowedOAuthFlows: ["code"],
      AllowedOAuthScopes: Match.arrayEquals(["openid", "email", "profile"]),
      GenerateSecret: false,
    });
    built.template.hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    });
    expect(built.stack.webConfig.login_ready).toBe(false);
  });

  // フロントのサインアウト（apps/web の signout.ts）は /logout の logout_uri と、続く /oauth2/authorize の redirect_uri に
  // /signed-out を渡す。設計（docs/nd-factory/detail/app-stack.md）は戻り先に 3 つを、ログアウト先に /signed-out だけを登録する
  it("戻り先は配信の頁の根・ログインをつなぐ戻り先・サインアウトの戻り先、ログアウト先はサインアウトの戻り先だけ", () => {
    const { props } = onlyResource(built.template, "AWS::Cognito::UserPoolClient");
    const callbacks = (props.CallbackURLs as unknown[]).map((url) => JSON.stringify(url));
    expect(callbacks).toHaveLength(3);
    for (const callback of callbacks) {
      expect(callback).toContain("https://");
      expect(callback).toContain("DomainName");
    }
    expect(callbacks[0]).toMatch(/"\/"\]/);
    expect(callbacks[1]).toMatch(/"\/me\/logins\/return"\]/);
    expect(callbacks[2]).toMatch(/"\/signed-out"\]/);
    expect(props.LogoutURLs).toEqual([(props.CallbackURLs as unknown[])[2]]);
  });

  // サインアウトの確認（prompt=none）と連携の prompt は managed login でだけ効く。設計（docs/nd-factory/detail/app-stack.md）は
  // ドメインの版を 2 にし、フロントのアプリのクライアントに managed login のスタイルを 1 件結ぶと決めている
  it("利用者プールのドメインは managed login（版 2）で、フロントのアプリのクライアントに managed login のスタイルを 1 件結ぶ", () => {
    built.template.hasResourceProperties("AWS::Cognito::UserPoolDomain", { Domain: LOGIN_DOMAIN, ManagedLoginVersion: 2 });
    const { id: clientId } = onlyResource(built.template, "AWS::Cognito::UserPoolClient");
    const brandings = built.template.findResources("AWS::Cognito::ManagedLoginBranding");
    expect(Object.values(brandings)).toHaveLength(1);
    const [branding] = Object.values(brandings) as { Properties: Record<string, unknown> }[];
    expect(branding?.Properties.ClientId).toEqual({ Ref: clientId });
    expect(branding?.Properties.UseCognitoProvidedValues).toBe(true);
  });
});

describe("AppStack のログイン（client_id あり）", () => {
  let built: Built;
  beforeAll(() => {
    built = build(withClientId(BASE_SETTINGS));
  });

  it("Google の IdP を作り、secret は器への動的な参照で渡す", () => {
    const idp = onlyResource(built.template, "AWS::Cognito::UserPoolIdentityProvider");
    expect(idp.props.ProviderType).toBe("Google");
    const details = idp.props.ProviderDetails as Record<string, unknown>;
    expect(details.client_id).toBe(GOOGLE_CLIENT_ID);
    expect(details.authorize_scopes).toBe("openid email profile");
    expect(JSON.stringify(details.client_secret)).toContain("{{resolve:secretsmanager:");
    expect(JSON.stringify(built.template.toJSON())).not.toContain('"SecretString"');
  });

  it("アプリのクライアントは Google だけを受け、フロントはログインの準備ができている", () => {
    built.template.hasResourceProperties("AWS::Cognito::UserPoolClient", { SupportedIdentityProviders: ["Google"] });
    // クライアントは IdP ができた後に作る。先に作ると Google を受けられない
    const idp = onlyResource(built.template, "AWS::Cognito::UserPoolIdentityProvider");
    const client = Object.values(built.template.toJSON().Resources as Record<string, { Type: string; DependsOn?: string[] }>).find(
      (r) => r.Type === "AWS::Cognito::UserPoolClient",
    );
    expect(client?.DependsOn).toContain(idp.id);
    expect(built.stack.webConfig.login_ready).toBe(true);
  });
});
