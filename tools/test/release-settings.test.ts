import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// リリースの承認は、次の設定がそろったときだけ NDF が求める（docs/nd-factory/release-from-main.md の「NDF の設定」）。
// production の approval が無いと承認なしでリリースでき、本番の行が auto だと main へのマージが承認を求めて止まる。

interface Declaration {
  branch_strategy: {
    release_strategy: string;
    branches: { production: string; base: string };
    release: {
      tag: string | null;
      github_release: boolean;
      ci?: { workflow?: string; checks?: string[] };
      deliveries: { kind: string; channel?: string }[];
    };
    deploy_environments: { name: string; role: string; channel?: string; approval?: boolean }[];
  };
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const { branch_strategy: strategy } = JSON.parse(
  readFileSync(join(ROOT, ".ndf", "project.json"), "utf8"),
) as Declaration;

describe("リリースの設定", () => {
  it("main だけを幹にし、タグと GitHub Release で出す", () => {
    expect(strategy.release_strategy).toBe("trunk");
    expect(strategy.branches).toEqual({ production: "main", base: "main" });
    expect(strategy.release).toMatchObject({ tag: "{version}", github_release: true });
  });

  it("リリースの前に、NDF が全体の ci を起動し、leak-check-push の成功を待つ", () => {
    expect(strategy.release.ci).toEqual({ workflow: "ci.yml", checks: ["leak-check-push"] });
  });

  it("本番の環境は、リリースの前に承認を求める", () => {
    const production = strategy.deploy_environments.filter((e) => e.role === "production");
    expect(production).toEqual([expect.objectContaining({ channel: "production", approval: true })]);
  });

  it("検証環境へのマージは承認を求めない", () => {
    const verify = strategy.deploy_environments.filter((e) => e.role === "verify");
    expect(verify).toEqual([expect.objectContaining({ channel: "base", approval: false })]);
  });

  it("本番へ main のマージで自動に届く行を持たない", () => {
    const production = strategy.release.deliveries.filter((d) => d.channel === "production");
    expect(production.length).toBeGreaterThan(0);
    expect(production.map((d) => d.kind)).not.toContain("auto");
  });
});
