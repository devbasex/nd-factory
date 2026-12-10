import { fileURLToPath } from "node:url";
import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import { infraValues, type Settings } from "@nd-factory/contracts/settings";
import { ACCESS_TOKEN_LIFETIME_MS, REFRESH_TOKEN_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { IDP_PROVIDER_NAMES, type WebConfig } from "@nd-factory/contracts/web-config";
import { CfnOutput, Duration, Fn, RemovalPolicy, SecretValue, Stack, type StackProps } from "aws-cdk-lib";
import { type CfnStage, CorsHttpMethod, HttpApi, HttpMethod, type HttpRoute } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpJwtAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import {
  Function as CloudFrontFunction,
  Distribution,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  PriceClass,
  S3OriginAccessControl,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import {
  OAuthScope,
  OidcAttributeRequestMethod,
  ProviderAttribute,
  UserPool,
  type UserPoolClient,
  UserPoolClientIdentityProvider,
  UserPoolIdentityProviderGoogle,
  UserPoolIdentityProviderOidc,
} from "aws-cdk-lib/aws-cognito";
import { AttributeType, Billing, TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Key, KeySpec, KeyUsage } from "aws-cdk-lib/aws-kms";
import { Architecture, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { BlockPublicAccess, Bucket, BucketEncryption } from "aws-cdk-lib/aws-s3";
import { BucketDeployment, Source } from "aws-cdk-lib/aws-s3-deployment";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import { CostWatch } from "./cost-watch.ts";
import { DbPrepFunction } from "./db-prep-function.ts";
import { type AppResourceNames, appResourceNames, applyTags, idpResponseUrl, loginDomainUrl, secretName } from "./naming.ts";
import { Network } from "./network.ts";
import { ProgressDb } from "./progress-db.ts";
import { ServiceTable } from "./service-table.ts";
import { TaskPlatform } from "./tasks.ts";
import { WEB_REWRITE_CODE } from "./web-rewrite.ts";

// アプリのスタック: 利用者プール・画面の配信・API・利用者の表・画面の設定の値と、GitHub のサインインの仲介と、
// ネットワーク・進行表の DB・DB の用意の関数・ECS のクラスタ・費用の見張り。
// 戻り先の URL が配信の名前を要り、画面の設定の値がすべてを要るため、1 つのスタックに置く。
// 1 つの差分と確認の値で反映する中身を縛れるよう、インフラの資源も同じスタックに置く

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const API_ENTRY = fileURLToPath(new URL("../../apps/api/src/users-handler.ts", import.meta.url));
const GITHUB_IDP_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/github-idp-fn.ts", import.meta.url));
const LOCK_FILE = fileURLToPath(new URL("../../package-lock.json", import.meta.url));

// 利用者プールに登録する GitHub の IdP の名前。ログインの行の idp の値（github）に当たる
const GITHUB_IDP_NAME = IDP_PROVIDER_NAMES.github;
// 仲介の経路。パスは仲介の関数（apps/api/src/modules/github-idp）が照らすものと同じ
const GITHUB_IDP_PATH = "/idp/github";
const GITHUB_IDP_ROUTES: readonly (readonly [HttpMethod, string])[] = [
  [HttpMethod.GET, "/.well-known/openid-configuration"],
  [HttpMethod.GET, "/authorize"],
  [HttpMethod.POST, "/token"],
  [HttpMethod.GET, "/userinfo"],
  [HttpMethod.GET, "/jwks"],
];
// 認可の無い経路なので、経路ごとに毎秒の数とバーストを絞る
const GITHUB_IDP_THROTTLE = { rate: 5, burst: 10 } as const;

export type AppStackProps = StackProps & {
  settings: Settings;
  // 画面のビルドの出力（apps/web/dist）。テストは一時のディレクトリを渡す
  webDistPath: string;
};

export class AppStack extends Stack {
  // 配信の置き場の config.json に書く値。反映のときに値が決まる部分はトークンのまま持つ
  readonly webConfig: WebConfig;
  readonly network: Network;
  // #6 のランナーのタスクの定義と RunTask の値が使う
  readonly tasks: TaskPlatform;
  readonly progressDb: ProgressDb;
  // #6 が呼ぶ権限と、終わりの記録の口の DynamoDB の権限（grantCompletionAccess）を足す
  readonly dbPrep: DbPrepFunction;
  readonly costWatch: CostWatch;

  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const s = props.settings;
    const names = appResourceNames(s);
    const github = s.login.github;
    const infra = infraValues(s);

    // 利用者の表。要求の数の課金にし、時間で費用を掛けない
    const table = new TableV2(this, "UsersTable", {
      tableName: names.usersTable,
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
      billing: Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // サービスの利用者の表。GitHub の仲介が使った認可コードの印を書き、#4 の利用者の行もこの表に置く。
    // 構成の ID を変えると表が作り直されるので、GitHub の設定の有無によらず同じ ID で作る
    const users = new ServiceTable(this, "DbUsers", { purpose: "users", names: s });

    // 経路の Lambda。Docker を使わず手元の esbuild で束ねる
    const fn = new NodejsFunction(this, "UsersFunction", {
      functionName: names.usersFunction,
      entry: API_ENTRY,
      handler: "handler",
      projectRoot: REPO_ROOT,
      depsLockFilePath: LOCK_FILE,
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: 256,
      // 形の正本の定数で指定する。core のリースの長さ（IDEMPOTENCY_LEASE_MS・LOGIN_DELETE_LEASE_MS）が同じ値から導かれる（#106 の決定 5）
      timeout: Duration.seconds(API_FUNCTION_TIMING.functionTimeoutSeconds),
      environment: { USERS_TABLE: table.tableName },
      // SDK も束ねる。実行環境に入っている SDK の版に頼らず、package-lock.json の版で動かす
      bundling: { forceDockerBundling: false, target: "node24", sourceMap: false, minify: true, externalModules: [] },
    });
    table.grantReadWriteData(fn);

    const { webBucket, distribution } = this.addWeb(names);
    const webOrigin = `https://${distribution.distributionDomainName}`;
    const webRoot = `${webOrigin}/`;

    const { userPool, client, githubSecret } = this.addLogin(names, s.login, webRoot);

    // API。認証の無い要求は JWT の認可で拒み、Lambda を起こさない
    const authorizer = new HttpJwtAuthorizer("Jwt", `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`, {
      authorizerName: names.jwtAuthorizer,
      jwtAudience: [client.userPoolClientId],
    });
    const api = new HttpApi(this, "Api", {
      apiName: names.api,
      corsPreflight: {
        allowOrigins: [webOrigin],
        allowMethods: [CorsHttpMethod.PUT],
        allowHeaders: ["authorization", "content-type"],
        // 画面が API の時刻を読めるよう Date を公開する（プラットフォームの文書の HTTP API の行）。
        // Retry-After の公開は設計の変更を待つ（#196）
        exposeHeaders: ["date"],
        maxAge: Duration.hours(1),
      },
    });
    api.addRoutes({
      // eslint-disable-next-line no-restricted-syntax -- #4 が置き換える
      path: "/v1/users",
      methods: [HttpMethod.PUT],
      integration: new HttpLambdaIntegration("UsersIntegration", fn),
      authorizer,
    });
    // client_id は、人が秘密の器へ client secret を入れた後に書く。無い間は仲介を作らない
    if (github?.client_id && githubSecret) {
      this.addGithubIdp({
        names,
        github: { clientId: github.client_id, signingKeys: github.signing_keys, activeSigningKey: github.active_signing_key },
        secret: githubSecret,
        userPool,
        client,
        api,
        table: users.table,
        redirectUri: idpResponseUrl(s, this.region),
      });
    }

    this.webConfig = {
      api_url: api.apiEndpoint,
      authority: loginDomainUrl(s, this.region),
      client_id: client.userPoolClientId,
      // Google か GitHub のクライアントの ID が入るまでは、画面はログインへ送らずに設定の待ちを示す
      login_ready: s.login.google.client_id !== undefined || github?.client_id !== undefined,
      // サインインに出す IdP。GitHub は login.github.client_id がある設置でだけ含める
      idps: github?.client_id ? ["google", "github"] : ["google"],
    };

    new BucketDeployment(this, "WebDeployment", {
      sources: [Source.asset(props.webDistPath), Source.jsonData("config.json", this.webConfig)],
      destinationBucket: webBucket,
      distribution,
      distributionPaths: ["/*"],
      // 開いたままのページは前の版のチャンクを後から取るので、反映で旧いファイルを消さない（#12 の決定 2）
      prune: false,
    });

    this.network = new Network(this, "Network", { cidr: infra.vpcCidr, names });
    this.tasks = new TaskPlatform(this, "Tasks", { network: this.network, names });
    this.progressDb = new ProgressDb(this, "ProgressDb", { network: this.network, maxAcu: infra.maxAcu, names });
    this.dbPrep = new DbPrepFunction(this, "DbPrep", {
      db: this.progressDb,
      names,
      secretPrefix: `${secretName(s, "progress-db")}/`,
    });
    this.costWatch = new CostWatch(this, "CostWatch", {
      budgetUsd: infra.budgetUsd,
      budgetScope: infra.budgetScope,
      emails: infra.opsEmails,
      tags: { prefix: s.prefix, env: s.environment },
      names,
    });

    new CfnOutput(this, "WebUrl", { value: webRoot });
    new CfnOutput(this, "ApiUrl", { value: api.apiEndpoint });

    applyTags(this, s);
  }

  // 画面の配信の資源（置き場・OAC・書き換えの関数・ディストリビューション）を作る
  private addWeb(names: AppResourceNames) {
    // 画面の配信。置き場は公開せず、CloudFront だけが OAC で読む
    const webBucket = new Bucket(this, "WebBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const oac = new S3OriginAccessControl(this, "WebOriginAccess", { originAccessControlName: names.webOriginAccess });
    const webBucketOrigin = S3BucketOrigin.withOriginAccessControl(webBucket, { originAccessControl: oac });
    // 画面のルート（path の最後の区切りに . が無い）を /index.html に書き換える関数（決定 141・#177）
    const webRewrite = new CloudFrontFunction(this, "WebRewrite", {
      functionName: names.webRewriteFunction,
      code: FunctionCode.fromInline(WEB_REWRITE_CODE),
      runtime: FunctionRuntime.JS_2_0,
      autoPublish: true,
    });
    // 403・404 を index.html に差し替えるエラーレスポンスは置かない。無い設定のファイルや成果物まで HTML の 200 で返すと、
    // 配信の失敗が隠れるため（決定 141）
    const distribution = new Distribution(this, "WebDistribution", {
      comment: names.distributionComment,
      defaultRootObject: "index.html",
      priceClass: PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: webBucketOrigin,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        functionAssociations: [{ function: webRewrite, eventType: FunctionEventType.VIEWER_REQUEST }],
      },
      // 画面のビルドの成果物は関数を動かさない。無いファイルは 403 のまま返す
      additionalBehaviors: {
        "/assets/*": { origin: webBucketOrigin, viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS },
      },
    });
    return { webBucket, distribution };
  }

  // Google と GitHub の secret の器・利用者プール・Google の IdP・画面のクライアントを作る。GitHub の IdP は
  // 仲介の URL が API を要るため、addGithubIdp が API の後に作る
  private addLogin(names: AppResourceNames, login: Settings["login"], webRoot: string) {
    const clientId = login.google.client_id;
    // Google の secret の器。値は自動で作り、人が本物の値で上書きする。生成の設定と名前は設定の値で変えない
    // （変えると器に新しい版ができ、人が入れた値を上書きしたかを版で見分けられなくなる）
    const googleSecret = new Secret(this, "GoogleOAuthSecret", {
      secretName: names.googleSecret,
      description: "Google の OAuth クライアントの secret。人が本物の値を入れる",
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
    });

    // GitHub の secret の器。GitHub を使う設置だけが持つ。値の扱いは Google の器と同じ
    const githubSecret = login.github
      ? new Secret(this, "GithubOAuthSecret", {
          secretName: names.githubSecret,
          description: "GitHub の OAuth App の client secret。人が本物の値を入れる",
          generateSecretString: { passwordLength: 32, excludePunctuation: true },
        })
      : undefined;

    // 利用者プール。自分の登録を止め、利用者は外の IdP（Google と GitHub）からだけ入る
    const userPool = new UserPool(this, "UserPool", {
      userPoolName: names.userPool,
      selfSignUpEnabled: false,
      signInAliases: { email: true },
    });
    userPool.addDomain("LoginDomain", { cognitoDomain: { domainPrefix: names.loginDomain } });

    let google: UserPoolIdentityProviderGoogle | undefined;
    if (clientId) {
      google = new UserPoolIdentityProviderGoogle(this, "GoogleIdp", {
        userPool,
        clientId,
        // 合成の出力に値を持たない動的な参照で渡す
        clientSecretValue: SecretValue.secretsManager(googleSecret.secretArn),
        scopes: ["openid", "email", "profile"],
        attributeMapping: { email: ProviderAttribute.GOOGLE_EMAIL },
      });
    }

    const providers = [
      ...(google ? [UserPoolClientIdentityProvider.GOOGLE] : []),
      ...(login.github?.client_id ? [UserPoolClientIdentityProvider.custom(GITHUB_IDP_NAME)] : []),
    ];
    const client = userPool.addClient("WebClient", {
      userPoolClientName: names.webClient,
      generateSecret: false,
      preventUserExistenceErrors: true,
      // セッションの取り消しの行を残す長さをこの 2 つの寿命から作るため、CDK の既定（access token は 60 分）に任せない
      accessTokenValidity: Duration.millis(ACCESS_TOKEN_LIFETIME_MS),
      refreshTokenValidity: Duration.millis(REFRESH_TOKEN_LIFETIME_MS),
      supportedIdentityProviders: providers.length > 0 ? providers : [UserPoolClientIdentityProvider.COGNITO],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [OAuthScope.OPENID, OAuthScope.EMAIL, OAuthScope.PROFILE],
        callbackUrls: [webRoot],
        logoutUrls: [webRoot],
      },
    });
    if (google) client.node.addDependency(google);
    return { userPool, client, githubSecret };
  }

  // GitHub のサインインの仲介（署名の KMS の鍵・仲介の関数・5 つの経路・利用者プールの OIDC の IdP）を作る。
  // 利用者プールは GitHub を OIDC の IdP として直に受けられないため、仲介を間に置く
  private addGithubIdp(props: {
    names: AppResourceNames;
    github: { clientId: string; signingKeys: readonly string[]; activeSigningKey: string };
    secret: Secret;
    userPool: UserPool;
    client: UserPoolClient;
    api: HttpApi;
    table: TableV2;
    redirectUri: string;
  }): void {
    const { github, api } = props;
    const issuer = `${api.apiEndpoint}${GITHUB_IDP_PATH}`;
    const keys = this.addGithubSigningKeys(github.signingKeys);
    const fn = this.addGithubIdpFunction({
      names: props.names,
      github,
      keys,
      issuer,
      redirectUri: props.redirectUri,
      table: props.table,
    });
    const routes = this.addGithubIdpRoutes(api, fn);
    const idp = this.addGithubOidcIdp({ userPool: props.userPool, clientId: github.clientId, secret: props.secret, issuer });
    idp.node.addDependency(fn, ...routes);
    // IdP ができる前にクライアントを作ると、GitHub を受けられない
    props.client.node.addDependency(idp);
  }

  // 署名の鍵は枠ごとに 1 本。枠の名前が同じ間は、構成の ID が同じで同じ鍵が残る。秘密鍵は KMS の外へ出ない。
  // 公開鍵は利用者プールがその都度読むので、枠を消した鍵は残さない
  private addGithubSigningKeys(slots: readonly string[]): { slot: string; key: Key }[] {
    return slots.map((slot) => ({
      slot,
      key: new Key(this, `GithubSigningKey-${slot}`, {
        keySpec: KeySpec.RSA_2048,
        keyUsage: KeyUsage.SIGN_VERIFY,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    }));
  }

  // 仲介の関数と、その実行のロールの権限を作る
  private addGithubIdpFunction(props: {
    names: AppResourceNames;
    github: { clientId: string; activeSigningKey: string };
    keys: readonly { slot: string; key: Key }[];
    issuer: string;
    redirectUri: string;
    table: TableV2;
  }): NodejsFunction {
    const { names, github, keys, issuer, table } = props;
    const fn = new NodejsFunction(this, "GithubIdpFunction", {
      functionName: names.githubIdpFunction,
      entry: GITHUB_IDP_ENTRY,
      handler: "handler",
      projectRoot: REPO_ROOT,
      depsLockFilePath: LOCK_FILE,
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: 256,
      // GitHub の呼び出しの全体の期限（方針 http-github の 30 秒）の途中で切られないようにする
      timeout: Duration.seconds(35),
      environment: {
        GITHUB_IDP_ISSUER: issuer,
        GITHUB_CLIENT_ID: github.clientId,
        GITHUB_IDP_REDIRECT_URI: props.redirectUri,
        GITHUB_SIGNING_KEYS: this.toJsonString(keys.map(({ slot, key }) => ({ slot, key_arn: key.keyArn }))),
        GITHUB_ACTIVE_SIGNING_KEY: github.activeSigningKey,
        USERS_TABLE: table.tableName,
      },
      bundling: { forceDockerBundling: false, target: "node24", sourceMap: false, minify: true, externalModules: [] },
    });
    // 仲介が持つ権限は署名・公開鍵の読み・印の行の書き込みだけ。client secret は利用者プールが token の要求に
    // 載せて送るので、秘密の器を読む権限を持たない
    const allow = (action: string, resources: string[]) => fn.addToRolePolicy(new PolicyStatement({ actions: [action], resources }));
    allow("kms:Sign", keys.filter(({ slot }) => slot === github.activeSigningKey).map(({ key }) => key.keyArn));
    allow("kms:GetPublicKey", keys.map(({ key }) => key.keyArn));
    allow("dynamodb:PutItem", [table.tableArn]);
    return fn;
  }

  // 仲介の 5 つの経路を API に足し、経路ごとのスロットルを書く。足した経路を返す
  private addGithubIdpRoutes(api: HttpApi, fn: NodejsFunction): HttpRoute[] {
    const integration = new HttpLambdaIntegration("GithubIdpIntegration", fn);
    const routes = GITHUB_IDP_ROUTES.flatMap(([method, path]) =>
      api.addRoutes({ path: `${GITHUB_IDP_PATH}${path}`, methods: [method], integration }),
    );
    const routeKeys = GITHUB_IDP_ROUTES.map(([method, path]) => `${method} ${GITHUB_IDP_PATH}${path}`);
    this.throttleRoutes(api, routeKeys, GITHUB_IDP_THROTTLE);
    // ステージの経路ごとの設定は、経路ができた後でないと API Gateway が拒む
    api.defaultStage?.node.addDependency(...routes);
    return routes;
  }

  // 利用者プールに、仲介を指す OIDC の IdP を登録する
  private addGithubOidcIdp(props: {
    userPool: UserPool;
    clientId: string;
    secret: Secret;
    issuer: string;
  }): UserPoolIdentityProviderOidc {
    const { issuer } = props;
    return new UserPoolIdentityProviderOidc(this, "GithubIdp", {
      userPool: props.userPool,
      name: GITHUB_IDP_NAME,
      clientId: props.clientId,
      // 合成の出力に値を持たない動的な参照の文字列で渡す
      clientSecret: SecretValue.secretsManager(props.secret.secretArn).unsafeUnwrap(),
      issuerUrl: issuer,
      endpoints: {
        authorization: `${issuer}/authorize`,
        token: `${issuer}/token`,
        userInfo: `${issuer}/userinfo`,
        jwksUri: `${issuer}/jwks`,
      },
      attributeRequestMethod: OidcAttributeRequestMethod.GET,
      scopes: ["openid"],
      attributeMapping: { email: ProviderAttribute.other("email"), emailVerified: ProviderAttribute.other("email_verified") },
    });
  }

  // HTTP API の既定のステージの経路ごとの設定に、経路のスロットルを書く。経路のキーは . を含むので、
  // addPropertyOverride の点で区切るパスを使わず、値をまとめて代入する
  private throttleRoutes(api: HttpApi, routeKeys: readonly string[], limit: { rate: number; burst: number }): void {
    const stage = api.defaultStage?.node.defaultChild as CfnStage | undefined;
    if (!stage) throw new Error("API に既定のステージが無い");
    stage.routeSettings = Object.fromEntries(
      routeKeys.map((key) => [key, { ThrottlingRateLimit: limit.rate, ThrottlingBurstLimit: limit.burst }]),
    );
  }

  // AZ を反映の時に Fn::GetAZs から 2 つ選ぶ。既定の getter は環境を明示したスタックで lookup を走らせ、
  // 合成に資格情報が要り、cdk.context.json に設置先の値が残る
  override get availabilityZones(): string[] {
    const azs = Fn.getAzs();
    return [Fn.select(0, azs), Fn.select(1, azs)];
  }
}
