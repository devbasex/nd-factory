import { describe, expect, it } from "vitest";
import { secretShapeIn } from "../src/secret-shapes.ts";
import { SECRET_TOOL_GROUPS, SECRET_TOOLS, secretTools, toolLabelOf } from "../src/secret-tools.ts";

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

  it.each(SECRET_TOOLS.flatMap((tool) => ("names" in tool ? [tool] : [])))("$id は日本語と英語の用途を持ち、どちらかが無いか空なら一覧を読めない", (tool) => {
    expect(secretTools.safeParse([tool]).success).toBe(true);
    for (const locale of ["ja", "en"] as const) {
      expect(secretShapeIn(tool.description[locale])).toBeNull();
      for (const broken of [undefined, ""]) expect(secretTools.safeParse([{ ...tool, description: { ...tool.description, [locale]: broken } }]).success).toBe(false);
    }
  });

  it("「何の値か」の数が名前の数と違えば、一覧を読めない", () => {
    const slack = SECRET_TOOLS.find((tool) => tool.id === "slack")!;
    expect(secretTools.safeParse([{ ...slack, labels: [{ ja: "トークン", en: "Token" }] }]).success).toBe(false);
  });

  const registered = SECRET_TOOLS.flatMap((tool) => ("names" in tool ? [tool] : []));

  it.each(registered)("$id に、接続の確認の操作も「無し」も書かなければ、一覧を読めない", ({ check, ...tool }) => {
    expect(secretTools.safeParse([{ ...tool, check }]).success).toBe(true);
    expect(secretTools.safeParse([{ ...tool, check: { by: "none" } }]).success).toBe(true);
    expect(secretTools.safeParse([tool]).success).toBe(false);
  });

  it("接続の確認に、GET と、読むだけと確かめた POST とコマンドのほかを書けば、一覧を読めない", () => {
    const readable = (id: string, change: object) => {
      const tool = registered.find((one) => one.id === id)!;
      return secretTools.safeParse([{ ...tool, check: { ...tool.check, ...change } }]).success;
    };
    expect(readable("openai", {})).toBe(true);
    expect(readable("openai", { method: "POST" })).toBe(false);
    expect(readable("openai", { method: "DELETE" })).toBe(false);
    expect(readable("slack", { url: "https://slack.com/api/chat.postMessage" })).toBe(false);
    expect(readable("openai", { url: "http://api.openai.com/v1/models" })).toBe(false);
    expect(readable("kubernetes", { args: ["delete", "pod", "example"] })).toBe(false);
    expect(readable("npm", { command: "sh" })).toBe(false);
  });

  it("接続の確認が、そのツールで登録しない名前を読むなら、一覧を読めない", () => {
    const redash = registered.find((tool) => tool.id === "redash")!;
    expect(secretTools.safeParse([{ ...redash, names: ["REDASH_API_KEY"], labels: redash.labels.slice(1) }]).success).toBe(false);
  });

  it.each([
    [{ name: "SLACK_BOT_TOKEN", tool: "slack" }, "Slack の Bot User OAuth Token"],
    // tool の無い前からの行は、名前から決める
    [{ name: "OPENAI_API_KEY" }, "OpenAI の API キー"],
    // 名前を変えても、値が 1 つのツールなら何の値かが決まる
    [{ name: "ACME_OPENAI_KEY", tool: "openai" }, "OpenAI の API キー"],
    [{ name: "ACME_SLACK", tool: "slack" }, "Slack"],
    [{ name: "ACME_API_KEY" }, null],
    // 一覧から外したツール
    [{ name: "ACME_API_KEY", tool: "acme_tool" }, null],
  ])("AI に渡す文に添えるツールと何の値か: %j は %s", (secret, label) => {
    expect(toolLabelOf(secret)).toBe(label);
  });

  it("どの分類にもツールがあり、フロントの「その他」と同じ id を使わない", () => {
    expect(SECRET_TOOL_GROUPS.filter((group) => idsIn(group).length === 0)).toEqual([]);
    expect(SECRET_TOOLS.map((tool) => tool.id)).not.toContain("other");
  });
});
