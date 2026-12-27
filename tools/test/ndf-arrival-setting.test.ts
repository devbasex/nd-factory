import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// 変更が検証環境に届いたかの調べ方 verify.arrival（#2668）。形は NDF の scoped-settings.schema.json（devbasex/ai-plugins#7245）が決める。
// 形が違うか、書いていなければ、NDF は本番の GitHub Release かマージで届いたとする
const settings = JSON.parse(readFileSync(new URL("../../.ndf/settings.json", import.meta.url), "utf8")) as { verify?: { arrival?: unknown } };

describe("verify.arrival", () => {
  it("検証環境の API の応答のヘッダーのコミットで見て、URL は環境変数の名前だけを書く", () => {
    expect(settings.verify?.arrival).toEqual({ by: "commit_header", url_env: "VERIFY_VERSION_URL", header: "nd-service-version" });
  });
});
