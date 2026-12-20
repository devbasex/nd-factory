// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isNdfAuthSite } from "../src/screens/me-ndf-auth-sites.ts";

// NDF の認証の許可の行き先で、外のリンクの確認を省くのは、ホストが一覧と完全に一致するときだけ（fewer-actions.md の「判断が分かれるもの」）

describe("NDF の認証の決まった行き先", () => {
  it("一覧のホストと完全に一致すれば、確認を省く", () => {
    expect(isNdfAuthSite("github", "https://github.com/login/device")).toBe(true);
    expect(isNdfAuthSite("claude", "https://claude.ai/oauth/authorize?code=true&state=example")).toBe(true);
    expect(isNdfAuthSite("codex", "https://auth.openai.com/codex/device")).toBe(true);
    expect(isNdfAuthSite("kiro", "https://view.awsapps.com/start/#/device?user_code=ABCD-EFGH")).toBe(true);
  });

  it.each([
    ["前に文字が付いたホスト", "https://evilgithub.com/login/device"],
    ["後ろに文字が付いたホスト", "https://github.com.example.com/login/device"],
    ["下位のドメイン", "https://login.github.com/login/device"],
    ["区切りの違うホスト", "https://github-com.example.com/login/device"],
    ["ユーザー名でホストに見せかけた URL", "https://github.com@example.com/login/device"],
    ["https でない URL", "http://github.com/login/device"],
    ["ポートの付いた URL", "https://github.com:8443/login/device"],
  ])("%s では、今と同じ確認を出す", (_, href) => {
    expect(isNdfAuthSite("github", href)).toBe(false);
  });

  it("ほかの種類の行き先では、確認を出す", () => {
    expect(isNdfAuthSite("github", "https://claude.ai/oauth/authorize")).toBe(false);
    expect(isNdfAuthSite("claude", "https://github.com/login/device")).toBe(false);
  });
});
