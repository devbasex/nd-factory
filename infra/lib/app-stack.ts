import { fileURLToPath } from "node:url";
import { infraValues, type Settings } from "@nd-factory/contracts/settings";
import { CfnOutput, Duration, Fn, RemovalPolicy, SecretValue, Stack, type StackProps } from "aws-cdk-lib";
import { CorsHttpMethod, HttpApi, HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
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
  ProviderAttribute,
  UserPool,
  UserPoolClientIdentityProvider,
  UserPoolIdentityProviderGoogle,
} from "aws-cdk-lib/aws-cognito";
import { AttributeType, Billing, TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { Architecture, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { BlockPublicAccess, Bucket, BucketEncryption } from "aws-cdk-lib/aws-s3";
import { BucketDeployment, Source } from "aws-cdk-lib/aws-s3-deployment";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import { CostWatch } from "./cost-watch.ts";
import { DbPrepFunction } from "./db-prep-function.ts";
import { appResourceNames, applyTags, loginDomainUrl, secretName, type AppResourceNames } from "./naming.ts";
import { Network } from "./network.ts";
import { ProgressDb } from "./progress-db.ts";
import { TaskPlatform } from "./tasks.ts";
import { WEB_REWRITE_CODE } from "./web-rewrite.ts";

// アプリのスタック: 利用者プール・画面の配信・API・利用者の表・画面の設定の値と、
// ネットワーク・進行表の DB・DB の用意の関数・ECS のクラスタ・費用の見張り。
// 戻り先の URL が配信の名前を要り、画面の設定の値がすべてを要るため、1 つのスタックに置く。
// 1 つの差分と確認の値で反映する中身を縛れるよう、インフラの資源も同じスタックに置く

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const API_ENTRY = fileURLToPath(new URL("../../apps/api/src/users-handler.ts", import.meta.url));
const LOCK_FILE = fileURLToPath(new URL("../../package-lock.json", import.meta.url));

export type AppStackProps = StackProps & {
  settings: Settings;
  // 画面のビルドの出力（apps/web/dist）。テストは一時のディレクトリを渡す
  webDistPath: string;
};

export class AppStack extends Stack {
  // 配信の置き場の config.json に書く値。反映のときに値が決まる部分はトークンのまま持つ
  readonly webConfig: { api_url: string; authority: string; client_id: string; login_ready: boolean };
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
    const clientId = s.login.google.client_id;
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
      timeout: Duration.seconds(10),
      environment: { USERS_TABLE: table.tableName },
      // SDK も束ねる。実行環境に入っている SDK の版に頼らず、package-lock.json の版で動かす
      bundling: { forceDockerBundling: false, target: "node24", sourceMap: false, minify: true, externalModules: [] },
    });
    table.grantReadWriteData(fn);

    const { webBucket, distribution } = this.addWeb(names);
    const webOrigin = `https://${distribution.distributionDomainName}`;
    const webRoot = `${webOrigin}/`;

    const { userPool, client } = this.addLogin(names, clientId, webRoot);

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

    this.webConfig = {
      api_url: api.apiEndpoint,
      authority: loginDomainUrl(s, this.region),
      client_id: client.userPoolClientId,
      // Google のクライアントの ID が入るまでは、画面はログインへ送らずに設定の待ちを示す
      login_ready: clientId !== undefined,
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

  // Google の secret の器・利用者プール・Google の IdP・画面のクライアントを作る
  private addLogin(names: AppResourceNames, clientId: string | undefined, webRoot: string) {
    // Google の secret の器。値は自動で作り、人が本物の値で上書きする。生成の設定と名前は設定の値で変えない
    // （変えると器に新しい版ができ、人が入れた値を上書きしたかを版で見分けられなくなる）
    const googleSecret = new Secret(this, "GoogleOAuthSecret", {
      secretName: names.googleSecret,
      description: "Google の OAuth クライアントの secret。人が本物の値を入れる",
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
    });

    // 利用者プール。自分の登録を止め、利用者は Google の IdP からだけ入る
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

    const client = userPool.addClient("WebClient", {
      userPoolClientName: names.webClient,
      generateSecret: false,
      preventUserExistenceErrors: true,
      supportedIdentityProviders: [google ? UserPoolClientIdentityProvider.GOOGLE : UserPoolClientIdentityProvider.COGNITO],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [OAuthScope.OPENID, OAuthScope.EMAIL, OAuthScope.PROFILE],
        callbackUrls: [webRoot],
        logoutUrls: [webRoot],
      },
    });
    if (google) client.node.addDependency(google);
    return { userPool, client };
  }

  // AZ を反映の時に Fn::GetAZs から 2 つ選ぶ。既定の getter は環境を明示したスタックで lookup を走らせ、
  // 合成に資格情報が要り、cdk.context.json に設置先の値が残る
  override get availabilityZones(): string[] {
    const azs = Fn.getAzs();
    return [Fn.select(0, azs), Fn.select(1, azs)];
  }
}
