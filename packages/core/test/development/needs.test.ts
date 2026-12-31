import { describe, expect, it } from "vitest";
import { developmentNeeds } from "../../src/development/needs.ts";

describe("開発に要るもの", () => {
  it("箇条と表の行から、シークレットとほかのリポジトリの名前と用途を読む。ほかの見出しの下は読まない", () => {
    const text = "## 使い方\n\n- `NOT_NEEDED`: 別の話\n\n## 開発に要るもの\n\n- `ACME_TOKEN`: 注文を読む\n- ログインの種類は Google\n- `acme/shared`: 部品を読む\n\n| `ACME_KEY` | 送る |\n\n## 範囲の外\n\n- `OTHER_KEY`: 使わない\n";
    expect(developmentNeeds(text)).toEqual({
      secrets: [{ name: "ACME_TOKEN", purpose: "注文を読む" }, { name: "ACME_KEY", purpose: "送る" }],
      repositories: [{ name: "acme/shared", purpose: "部品を読む" }],
    });
  });

  it("見出しが無ければ空を返す", () => {
    expect(developmentNeeds("# 要求\n")).toEqual({ secrets: [], repositories: [] });
  });
});
