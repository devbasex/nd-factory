import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// 確かめの AI が書き込んでよい検証用のリポジトリ writable_repos（#3038）。形は NDF の scoped-settings.schema.json（devbasex/ai-plugins#7429）が決める。
// このリポジトリは公開なので、名前を直に書く { repo } の形は使わない（Value 7）
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const settings = JSON.parse(read(".ndf/settings.json")) as { verify: { environments: Record<string, { writable_repos?: Record<string, string>[] }> } };
const names = ["VERIFY_WRITABLE_REPO_1", "VERIFY_WRITABLE_REPO_2"];

describe("verify.environments の writable_repos", () => {
  it("session-container だけが、環境変数の名前で検証用のリポジトリを指す", () => {
    const written = Object.entries(settings.verify.environments).flatMap(([name, { writable_repos }]) => (writable_repos ? [[name, writable_repos]] : []));
    expect(written).toEqual([["session-container", names.map((env) => ({ env }))]]);
  });

  it.each(["docs/nd-factory/verification-machines.md", "docs/nd-factory/detail/verify-environments.md"])("人が登録する環境変数の名前が %s にある", (path) => {
    const text = read(path);
    expect(names.filter((name) => !text.includes(name))).toEqual([]);
  });
});
