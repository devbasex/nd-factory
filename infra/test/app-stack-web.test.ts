import type { Settings } from "@nd-factory/contracts/settings";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import { WEB_MARK_CODE, WEB_REWRITE_CODE } from "../lib/web-rewrite.ts";
import { BASE_SETTINGS, TEST_ENV, newApp, stackRuleViolations, tempNdRuntimeBundle, tempWebDist, withClientId } from "./support.ts";

// フロントの配信の資源（置き場・その方針・OAC・書き換えの関数・ディストリビューション）の今の形を固定する。
// 構築の置き場を変えても、論理 ID・プロパティ・資源の間の参照が変わらないことを確かめる
// （論理 ID が変わると、反映で置き場やディストリビューションが作り直され、フロントの URL が変わる）

type CfnResource = {
  Type: string;
  Properties?: Record<string, unknown>;
  DependsOn?: string[];
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
};
type Built = { stack: AppStack; template: Record<string, unknown>; resources: Record<string, CfnResource> };

function build(s: Settings): Built {
  const stack = new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: s, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() });
  const template = Template.fromStack(stack).toJSON() as Record<string, unknown>;
  return { stack, template, resources: template.Resources as Record<string, CfnResource> };
}

const WEB_TYPES = [
  "AWS::S3::Bucket",
  "AWS::S3::BucketPolicy",
  "AWS::CloudFront::OriginAccessControl",
  "AWS::CloudFront::Function",
  "AWS::CloudFront::Distribution",
];

// 配信の資源の論理 ID を、テンプレートに並ぶ順のまま型と組にする
function webIds(b: Built): [string, string][] {
  return Object.entries(b.resources)
    // 画像の一時置き場（InputImages…）はフロントの配信の資源でないので外す
    .filter(([id, r]) => WEB_TYPES.includes(r.Type) && id.startsWith("Web"))
    .map(([id, r]) => [id, r.Type]);
}

const TAGS = [
  { Key: "app-env", Value: "test" },
  { Key: "app-prefix", Value: "acme" },
];
const BUCKET_ARN = { "Fn::GetAtt": ["WebBucket12880F5B", "Arn"] };
const BUCKET_OBJECTS = { "Fn::Join": ["", [BUCKET_ARN, "/*"]] };
const ORIGIN_ID = "acmetestappWebDistributionOrigin13759A72B";
const CACHING_OPTIMIZED = "658327ea-f89d-4fab-a63d-7e88639e58f6";
const WEB_ROOT = { "Fn::Join": ["", ["https://", { "Fn::GetAtt": ["WebDistribution59C46482", "DomainName"] }, "/"]] };
const WEB_LINK_RETURN = {
  "Fn::Join": ["", ["https://", { "Fn::GetAtt": ["WebDistribution59C46482", "DomainName"] }, "/me/logins/return"]],
};
const WEB_SIGNED_OUT = {
  "Fn::Join": ["", ["https://", { "Fn::GetAtt": ["WebDistribution59C46482", "DomainName"] }, "/signed-out"]],
};
const WEB_ORIGIN = { "Fn::Join": ["", ["https://", { "Fn::GetAtt": ["WebDistribution59C46482", "DomainName"] }]] };

const BUCKET = {
  Type: "AWS::S3::Bucket",
  Properties: {
    BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] },
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    },
    // フロントの反映と nd ランタイムの配布物の反映（BucketDeployment が 2 つ）が置き場を持つ印のタグが加わる
    Tags: [...TAGS, { Key: "aws-cdk:cr-owned:1fab9e55", Value: "true" }, { Key: "aws-cdk:cr-owned:318e7f23", Value: "true" }],
  },
  UpdateReplacePolicy: "Retain",
  DeletionPolicy: "Retain",
};

const BUCKET_POLICY = {
  Type: "AWS::S3::BucketPolicy",
  Properties: {
    Bucket: { Ref: "WebBucket12880F5B" },
    PolicyDocument: {
      Statement: [
        {
          Action: "s3:*",
          Condition: { Bool: { "aws:SecureTransport": "false" } },
          Effect: "Deny",
          Principal: { AWS: "*" },
          Resource: [BUCKET_ARN, BUCKET_OBJECTS],
        },
        {
          Action: "s3:GetObject",
          Condition: {
            StringEquals: {
              "AWS:SourceArn": {
                "Fn::Join": [
                  "",
                  [
                    "arn:",
                    { Ref: "AWS::Partition" },
                    ":cloudfront::",
                    { Ref: "AWS::AccountId" },
                    ":distribution/",
                    { Ref: "WebDistribution59C46482" },
                  ],
                ],
              },
            },
          },
          Effect: "Allow",
          Principal: { Service: "cloudfront.amazonaws.com" },
          Resource: BUCKET_OBJECTS,
        },
      ],
      Version: "2012-10-17",
    },
  },
};

const OAC = {
  Type: "AWS::CloudFront::OriginAccessControl",
  Properties: {
    OriginAccessControlConfig: {
      Name: "acme-test-web",
      OriginAccessControlOriginType: "s3",
      SigningBehavior: "always",
      SigningProtocol: "sigv4",
    },
  },
};

const REWRITE = {
  Type: "AWS::CloudFront::Function",
  Properties: {
    AutoPublish: true,
    FunctionCode: WEB_REWRITE_CODE,
    FunctionConfig: { Comment: "acme-test-web-rewrite", Runtime: "cloudfront-js-2.0" },
    Name: "acme-test-web-rewrite",
    Tags: TAGS,
  },
};

const MARK = {
  Type: "AWS::CloudFront::Function",
  Properties: {
    AutoPublish: true,
    FunctionCode: WEB_MARK_CODE,
    FunctionConfig: { Comment: "acme-test-web-mark", Runtime: "cloudfront-js-2.0" },
    Name: "acme-test-web-mark",
    Tags: TAGS,
  },
};

const DISTRIBUTION = {
  Type: "AWS::CloudFront::Distribution",
  Properties: {
    DistributionConfig: {
      CacheBehaviors: [
        {
          CachePolicyId: CACHING_OPTIMIZED,
          Compress: true,
          PathPattern: "/assets/*",
          TargetOriginId: ORIGIN_ID,
          ViewerProtocolPolicy: "redirect-to-https",
        },
      ],
      Comment: "acme-test-web",
      DefaultCacheBehavior: {
        CachePolicyId: CACHING_OPTIMIZED,
        Compress: true,
        FunctionAssociations: [
          { EventType: "viewer-request", FunctionARN: { "Fn::GetAtt": ["WebRewrite6E84AC38", "FunctionARN"] } },
          { EventType: "viewer-response", FunctionARN: { "Fn::GetAtt": ["WebMark2CAAC0B7", "FunctionARN"] } },
        ],
        TargetOriginId: ORIGIN_ID,
        ViewerProtocolPolicy: "redirect-to-https",
      },
      DefaultRootObject: "index.html",
      Enabled: true,
      HttpVersion: "http2",
      IPV6Enabled: true,
      Origins: [
        {
          DomainName: { "Fn::GetAtt": ["WebBucket12880F5B", "RegionalDomainName"] },
          Id: ORIGIN_ID,
          OriginAccessControlId: { "Fn::GetAtt": ["WebOriginAccess31B68DDB", "Id"] },
          S3OriginConfig: { OriginAccessIdentity: "" },
        },
      ],
      PriceClass: "PriceClass_100",
    },
    Tags: TAGS,
  },
};

function describeWeb(title: string, settings: () => Settings): void {
  describe(title, () => {
    let b: Built;
    beforeAll(() => {
      b = build(settings());
    });

    it("配信の資源は置き場・方針・OAC・書き換えの関数・印の関数・ディストリビューションの 6 つで、論理 ID と並びが決まっている", () => {
      expect(webIds(b)).toEqual([
        ["WebBucket12880F5B", "AWS::S3::Bucket"],
        ["WebBucketPolicy95D08FAA", "AWS::S3::BucketPolicy"],
        ["WebOriginAccess31B68DDB", "AWS::CloudFront::OriginAccessControl"],
        ["WebRewrite6E84AC38", "AWS::CloudFront::Function"],
        ["WebMark2CAAC0B7", "AWS::CloudFront::Function"],
        ["WebDistribution59C46482", "AWS::CloudFront::Distribution"],
      ]);
    });

    it("配信の資源はログインの資源の前に並ぶ", () => {
      const ids = Object.keys(b.resources);
      const at = (id: string) => ids.indexOf(id);
      expect(at("WebBucket12880F5B")).toBeGreaterThanOrEqual(0);
      expect(at("WebDistribution59C46482")).toBeLessThan(at("GoogleOAuthSecret963EF6DE"));
      expect(at("WebDistribution59C46482")).toBe(at("WebBucket12880F5B") + 5);
    });

    it("置き場は公開せず S3 の鍵で暗号化し、スタックを消しても残る", () => {
      expect(b.resources.WebBucket12880F5B).toEqual(BUCKET);
    });

    it("置き場の方針は HTTPS でない要求を拒み、このディストリビューションにだけ読ませる", () => {
      expect(b.resources.WebBucketPolicy95D08FAA).toEqual(BUCKET_POLICY);
    });

    it("OAC は名前を持ち、S3 を常に署名して読む", () => {
      expect(b.resources.WebOriginAccess31B68DDB).toEqual(OAC);
    });

    it("書き換えの関数は名前・コード・実行環境を持ち、自動で公開する", () => {
      expect(b.resources.WebRewrite6E84AC38).toEqual(REWRITE);
    });

    it("印の関数は名前・コード・実行環境を持ち、自動で公開する", () => {
      expect(b.resources.WebMark2CAAC0B7).toEqual(MARK);
    });

    it("ディストリビューションは OAC で置き場を読み、既定の振る舞いにだけ書き換えの関数と印の関数を結ぶ", () => {
      expect(b.resources.WebDistribution59C46482).toEqual(DISTRIBUTION);
    });

    it("フロントの反映は置き場とディストリビューションを指し、旧いファイルを消さず全体を無効にする", () => {
      // フロントの反映（config.json を持つ）。nd ランタイムの配布物の反映は app-stack/ のテストが確かめる
      const deployments = Object.values(b.resources).filter((r) => r.Type === "Custom::CDKBucketDeployment" && r.Properties?.SourceMarkers !== undefined && JSON.stringify(r.Properties?.DestinationBucketName).includes("WebBucket"));
      expect(deployments).toHaveLength(1);
      const props = deployments[0]!.Properties!;
      expect(props.DestinationBucketName).toEqual({ Ref: "WebBucket12880F5B" });
      expect(props.DistributionId).toEqual({ Ref: "WebDistribution59C46482" });
      expect(props.DistributionPaths).toEqual(["/*"]);
      expect(props.Prune).toBe(false);
    });

    it("アプリのクライアントの戻り先は配信の頁の根とログインをつなぐ戻り先、ログアウト先と出力の WebUrl は配信の頁の根", () => {
      const client = b.resources.UserPoolWebClient4C9370B0!.Properties!;
      expect(client.CallbackURLs).toEqual([WEB_ROOT, WEB_LINK_RETURN, WEB_SIGNED_OUT]);
      expect(client.LogoutURLs).toEqual([WEB_SIGNED_OUT]);
      expect((b.template.Outputs as Record<string, unknown>).WebUrl).toEqual({ Value: WEB_ROOT });
    });

    it("API の CORS は配信の頁の元だけを許す", () => {
      const api = b.resources.ApiF70053CD!.Properties!;
      expect((api.CorsConfiguration as { AllowOrigins: unknown }).AllowOrigins).toEqual([WEB_ORIGIN]);
    });
  });
}

describeWeb("AppStack のフロントの配信の資源（client_id なし）", () => BASE_SETTINGS);
describeWeb("AppStack のフロントの配信の資源（client_id あり）", () => withClientId(BASE_SETTINGS));

// 設定に domain を書いた設置（#693）。値は作り物
describe("AppStack のフロントの配信の資源（domain あり）", () => {
  const DOMAIN = { name: "nd.example.com", hosted_zone_id: "Z0000000EXAMPLE" };
  const ORIGIN = "https://nd.example.com";
  let b: Built;
  let base: Built;
  beforeAll(() => {
    b = build({ ...BASE_SETTINGS, domain: DOMAIN });
    base = build(BASE_SETTINGS);
  });
  const ofType = (type: string) => Object.values(b.resources).filter((r) => r.Type === type);

  it("ディストリビューションに別名と、us-east-1 の DNS で検証した証明書を付ける", () => {
    const config = b.resources.WebDistribution59C46482!.Properties!.DistributionConfig as Record<string, unknown>;
    expect(config.Aliases).toEqual([DOMAIN.name]);
    const certificate = (config.ViewerCertificate as { AcmCertificateArn: { "Fn::GetAtt": [string, string] } }).AcmCertificateArn["Fn::GetAtt"][0];
    expect(b.resources[certificate]!.Properties).toMatchObject({ DomainName: DOMAIN.name, HostedZoneId: DOMAIN.hosted_zone_id, Region: "us-east-1" });
  });

  it("ホストゾーンに作るレコードは、フロントのドメイン名の A と AAAA のエイリアスだけ", () => {
    const records = ofType("AWS::Route53::RecordSet").map((r) => [r.Properties!.Type, r.Properties!.Name, r.Properties!.HostedZoneId]);
    expect(records).toEqual([
      ["A", `${DOMAIN.name}.`, DOMAIN.hosted_zone_id],
      ["AAAA", `${DOMAIN.name}.`, DOMAIN.hosted_zone_id],
    ]);
  });

  it("フロントの出所を使う所（CORS・戻り先とサインアウト先・関数の環境変数・配布物の URL・WebUrl）がすべて独自のドメインになる", () => {
    const api = b.resources.ApiF70053CD!.Properties!;
    expect((api.CorsConfiguration as { AllowOrigins: unknown }).AllowOrigins).toEqual([ORIGIN]);
    const client = b.resources.UserPoolWebClient4C9370B0!.Properties!;
    expect(client.CallbackURLs).toEqual([`${ORIGIN}/`, `${ORIGIN}/me/logins/return`, `${ORIGIN}/signed-out`]);
    expect(client.LogoutURLs).toEqual([`${ORIGIN}/signed-out`]);
    expect((b.template.Outputs as Record<string, unknown>).WebUrl).toEqual({ Value: `${ORIGIN}/` });
    const env = (id: string) => (b.resources[id]!.Properties!.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(env("ApiFunctionCE271BD4").WEB_ORIGIN).toBe(ORIGIN);
    expect(env("NotifyFunction0D8C391B").WEB_ORIGIN).toBe(ORIGIN);
    expect(env("MachineApiFunctionB4726929").WEB_ORIGIN).toBe(ORIGIN);
    for (const id of ["ApiFunctionCE271BD4", "MachineApiFunctionB4726929"]) {
      expect(String(env(id).ND_RUNTIME_DOWNLOAD_URL)).toMatch(/^https:\/\/nd\.example\.com\/downloads\/nd-runtime-[0-9a-f]{12}\.mjs$/);
    }
  });

  it("書き換えの関数は、古い名前の要求を独自のドメインへ移すコードになる", () => {
    const code = String(b.resources.WebRewrite6E84AC38!.Properties!.FunctionCode);
    expect(code).toContain('"nd.example.com"');
    expect(code).not.toBe(WEB_REWRITE_CODE);
  });

  it("フロントの設定の値に origin_moved が入る。domain の無い設置には入らない", () => {
    expect(b.stack.webConfig.origin_moved).toBe(true);
    expect(base.stack.webConfig).not.toHaveProperty("origin_moved");
  });

  it("スタックの決まりの検査に当たらない", () => {
    expect(stackRuleViolations(Template.fromStack(b.stack))).toEqual([]);
  });

  it("domain の無い設置には証明書・レコード・別名が無い", () => {
    expect(Object.values(base.resources).filter((r) => ["AWS::Route53::RecordSet", "AWS::CloudFormation::CustomResource"].includes(r.Type))).toEqual([]);
    const config = base.resources.WebDistribution59C46482!.Properties!.DistributionConfig as Record<string, unknown>;
    expect(config.Aliases).toBeUndefined();
    expect(config.ViewerCertificate).toBeUndefined();
  });
});
