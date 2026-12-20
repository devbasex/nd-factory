import { describe, expect, it } from "vitest";
import { candidateOf, envNameReason, SECRET_SOURCES, secretCandidate } from "../src/secret-sources.ts";

// PC から転送するときの、探す場所の一覧と推す扱い（docs/nd-factory/secret-transfer.md の「見つける場所」「推す扱い」）

describe("探す場所の一覧", () => {
  it("どの場所もホームの中の決めた場所で、ホームの全体を指さない", () => {
    for (const { path } of SECRET_SOURCES) {
      expect(path).toMatch(/^~\/\.[^/]/);
    }
  });
});

describe("推す扱い", () => {
  it.each([
    ["OPENAI_API_KEY", "known_tool"],
    ["ACME_PASSWORD", "secret_suffix"],
    ["ACME_DATABASE_URL", "secret_suffix"],
    ["PATH", "local_setting"],
    ["HOMEBREW_PREFIX", "local_setting"],
    ["GIT_AUTHOR_NAME", "name_not_allowed"],
    ["AWS_ACCESS_KEY_ID", "cloud_key_not_allowed"],
    ["ACME_REGION", "not_secret_like"],
  ] as const)("%s は %s", (name, reason) => {
    expect(envNameReason(name)).toBe(reason);
  });

  it("SSH の秘密鍵は「写す」でも選ばずに始め、上限を超えるファイルは「写せない」にする", () => {
    expect(candidateOf({ name: "SSH_PRIVATE_KEY_FILE", kind: "file", location: "~/.ssh/id_acme", bytes: 400, reason: "ssh_key" })).toMatchObject({ advice: "copy", selected: false, tool: "ssh" });
    expect(candidateOf({ name: "KUBECONFIG", kind: "file", location: "~/.kube/config", bytes: 32_769, reason: "config_file" })).toMatchObject({ advice: "refused", reason: "value_too_long", selected: false });
  });

  it("候補の形は値の欄を持たない", () => {
    expect(Object.keys(secretCandidate.shape)).not.toContain("value");
    expect(secretCandidate.safeParse({ ...candidateOf({ name: "ACME_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" }), value: "acme" }).success).toBe(false);
  });
});
