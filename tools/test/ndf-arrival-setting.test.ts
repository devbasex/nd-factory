import { readFileSync } from "node:fs";
import { DEPLOY_PATHS } from "@nd-factory/contracts/deploy-batching";
import { describe, expect, it } from "vitest";

// 変更が検証環境に届いたかの調べ方 verify.arrival（#2668）。形は NDF の scoped-settings.schema.json（devbasex/ai-plugins#7245）が決める。
// 形が違うか、書いていなければ、NDF は本番の GitHub Release かマージで届いたとする
const settings = JSON.parse(readFileSync(new URL("../../.ndf/settings.json", import.meta.url), "utf8")) as { verify?: { arrival?: { deploy_paths?: unknown } } };

describe("verify.arrival", () => {
  it("検証環境の API の応答のヘッダーのコミットで見て、URL は環境変数の名前だけを書く", () => {
    expect(settings.verify?.arrival).toMatchObject({ by: "commit_header", url_env: "VERIFY_VERSION_URL", header: "nd-service-version" });
  });

  it("deploy_paths は、反映のパイプラインを始める DEPLOY_PATHS と同じ値である。落ちたら .ndf/settings.json を DEPLOY_PATHS に合わせる", () => {
    expect(settings.verify?.arrival?.deploy_paths).toEqual(DEPLOY_PATHS);
  });
});
