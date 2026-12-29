import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { WEB_MARK_CODE, WEB_REWRITE_CODE } from "../../lib/web-rewrite.ts";
import { AppStack } from "../../lib/app-stack.ts";
import { BASE_SETTINGS, newApp, tempNdRuntimeBundle, tempWebDist, TEST_ENV } from "../support.ts";
import { LOGIN_DOMAIN, type Built, build, soleResource, webDistribution } from "./support.ts";

type CacheBehavior = {
  PathPattern?: string;
  TargetOriginId: string;
  ViewerProtocolPolicy: string;
  FunctionAssociations?: { EventType: string; FunctionARN: unknown }[];
};
type DistributionConfig = {
  DefaultCacheBehavior: CacheBehavior;
  CacheBehaviors?: CacheBehavior[];
  CustomErrorResponses?: unknown[];
  Origins: { Id: string; OriginAccessControlId?: unknown }[];
};

function distributionConfig(template: Template): DistributionConfig {
  return webDistribution(template).props.DistributionConfig as DistributionConfig;
}

describe("AppStack のフロントの配信", () => {
  let built: Built;
  beforeAll(() => {
    built = build(BASE_SETTINGS);
  });

  it("フロントの設定の値は利用者プールのドメインの URL・API の URL・クライアントの ID を持つ", () => {
    const cfg = built.stack.resolve(built.stack.webConfig) as Record<string, unknown>;
    expect(cfg.authority).toBe(`https://${LOGIN_DOMAIN}.auth.us-west-2.amazoncognito.com`);
    expect(JSON.stringify(cfg.api_url)).toContain("ApiEndpoint");
    expect(JSON.stringify(cfg.client_id)).toContain("Ref");
    // フロントの配信の置き換え（SourceMarkers に config.json を持つもの）。nd ランタイムの配布物の置き換えは別に 1 つある
    const deploy = soleResource(built.template, "WebDeployment", (r) => r.Type === "Custom::CDKBucketDeployment" && r.Properties?.SourceMarkers !== undefined && JSON.stringify(r.Properties?.DestinationBucketName).includes("WebBucket"));
    expect(deploy.props.SourceMarkers).toBeDefined();
    expect(deploy.props.DistributionPaths).toEqual(["/*"]);
    // 消去は頼むが完了を待たない。CloudFront の確かめの遅れで配布と戻しが失敗し、スタックが止まらないように（#1333）
    expect(deploy.props.WaitForDistributionInvalidation).toBe(false);
    // 開いたままのページが前の版のチャンクを取れるように、旧いファイルを消さない（#12 の決定 2）
    expect(deploy.props.Prune).toBe(false);
  });

  it("サービスのバージョンだけを替えた反映では、config.json だけが変わり、フロントの配布物の中身は変わらない（#3071）", () => {
    const [webDistPath, ndRuntimeBundlePath] = [tempWebDist(), tempNdRuntimeBundle()];
    const deployed = (serviceVersion: string) => {
      const stack = new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: BASE_SETTINGS, webDistPath, ndRuntimeBundlePath, serviceVersion });
      const { props } = soleResource(Template.fromStack(stack), "WebDeployment", (r) => r.Type === "Custom::CDKBucketDeployment" && r.Properties?.SourceMarkers !== undefined && JSON.stringify(r.Properties?.DestinationBucketName).includes("WebBucket"));
      expect(stack.webConfig.service_version).toBe(serviceVersion);
      return props.SourceObjectKeys as unknown[];
    };
    // 反映するもとは、フロントの配布物・config.json・ファイルの一覧の順
    const [before, after] = [deployed("2026.12.28-0524+0123456789ab"), deployed("2026.12.29-0101+ba9876543210")];
    expect(before).toHaveLength(3);
    expect(before.map((key, i) => JSON.stringify(key) === JSON.stringify(after[i]))).toEqual([true, false, true]);
  });

  it("番号を渡さない合成の config.json は、番号の項目を持たない", () => {
    expect(built.stack.webConfig).not.toHaveProperty("service_version");
  });

  it("フロントの置き場は公開せず、配信は OAC で読む", () => {
    built.template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    built.template.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: Match.objectLike({ Name: "acme-test-web", OriginAccessControlOriginType: "s3" }),
    });
    built.template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({ DefaultRootObject: "index.html" }),
    });
  });

  it("配信の既定の振る舞いは HTTP を HTTPS へ転送する（#177 の受け入れ条件 14）", () => {
    const config = distributionConfig(built.template);
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe("redirect-to-https");
  });

  it("既定の振る舞いに、書き換えの関数が viewer request でちょうど 1 つ結ばれる（#177 の受け入れ条件 8）", () => {
    const fn = soleResource(built.template, "書き換えの関数", (r) => r.Type === "AWS::CloudFront::Function" && r.Properties?.Name === "acme-test-web-rewrite");
    expect(fn.props.AutoPublish).toBe(true);
    expect(fn.props.FunctionCode).toBe(WEB_REWRITE_CODE);
    expect((fn.props.FunctionConfig as { Runtime: string }).Runtime).toBe("cloudfront-js-2.0");
    const associations = distributionConfig(built.template).DefaultCacheBehavior.FunctionAssociations ?? [];
    expect(associations.filter((a) => a.EventType === "viewer-request")).toEqual([{ EventType: "viewer-request", FunctionARN: { "Fn::GetAtt": [fn.id, "FunctionARN"] } }]);
  });

  it("既定の振る舞いに、nd-factory の印を付ける関数が viewer response で 1 つ結ばれる", () => {
    const fn = soleResource(built.template, "印の関数", (r) => r.Type === "AWS::CloudFront::Function" && r.Properties?.Name === "acme-test-web-mark");
    expect(fn.props.FunctionCode).toBe(WEB_MARK_CODE);
    const associations = distributionConfig(built.template).DefaultCacheBehavior.FunctionAssociations ?? [];
    expect(associations.filter((a) => a.EventType === "viewer-response")).toEqual([{ EventType: "viewer-response", FunctionARN: { "Fn::GetAtt": [fn.id, "FunctionARN"] } }]);
  });

  it("/assets/* の振る舞いがあり、関数を結ばず、既定と同じ保存先を読み HTTPS へ転送する（#177 の受け入れ条件 9・10）", () => {
    const config = distributionConfig(built.template);
    const assets = (config.CacheBehaviors ?? []).filter((b) => b.PathPattern === "/assets/*");
    expect(assets).toHaveLength(1);
    expect(assets[0]!.FunctionAssociations ?? []).toEqual([]);
    expect(assets[0]!.TargetOriginId).toBe(config.DefaultCacheBehavior.TargetOriginId);
    expect(assets[0]!.ViewerProtocolPolicy).toBe("redirect-to-https");
    expect(config.Origins).toHaveLength(1);
    expect(config.Origins[0]!.OriginAccessControlId).toBeDefined();
  });

  it("403 か 404 を差し替えるエラーレスポンスの設定が無い（#177 の受け入れ条件 11）", () => {
    expect(distributionConfig(built.template).CustomErrorResponses).toBeUndefined();
  });
});
