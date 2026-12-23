import { describe, expect, it } from "vitest";
import { SECRET_TOOL_GROUPS, SECRET_TOOLS } from "../src/secret-tools.ts";

// 登録で選べるツールの一覧（docs/nd-factory/detail/secrets.md の「登録で選べるツール」）

const idsIn = (...groups: string[]) => SECRET_TOOLS.filter((tool) => groups.includes(tool.group)).map((tool) => tool.id);

describe("SECRET_TOOLS", () => {
  it("外へ公開・投稿・管理・接続ができるものは、始めるときに選んだ回だけ渡す", () => {
    const always = SECRET_TOOLS.flatMap((tool) => ("names" in tool && tool.delivery === "always" ? [tool.id] : []));
    expect(always).toEqual(["aws_sso", "gcp_project", "openai", "gemini", "context7", "redash", "redmine"]);
  });

  it("ファイルを読むツールと、改行のある値だけをファイルで渡す", () => {
    const files = SECRET_TOOLS.flatMap((tool) => ("names" in tool && tool.kind === "file" ? tool.names : []));
    expect(files).toEqual(["AWS_CONFIG_FILE", "GOOGLE_APPLICATION_CREDENTIALS", "NPM_CONFIG_USERCONFIG", "SSH_PRIVATE_KEY_FILE", "KUBECONFIG"]);
  });

  it("NDF の認証でログインするものと、断るものは、名前を持たない", () => {
    expect(idsIn("login")).toEqual(["github", "claude", "codex", "kiro"]);
    expect(idsIn("refused")).toEqual(["aws_access_key", "gcp_service_account_key"]);
  });

  it("どの分類にもツールがあり、フロントの「その他」と同じ id を使わない", () => {
    expect(SECRET_TOOL_GROUPS.filter((group) => idsIn(group).length === 0)).toEqual([]);
    expect(SECRET_TOOLS.map((tool) => tool.id)).not.toContain("other");
  });
});
