import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { DEPLOY_PATHS } from "@nd-factory/contracts/deploy-batching";
import { HELP_PAGE_PATH, HELP_PATH, helpPage } from "@nd-factory/contracts/help";
import { describe, expect, it } from "vitest";
import { deployNeeded } from "../checks/src/deploy-merges.ts";
import { ROOT } from "./support/docs-text.ts";

// 反映の要る置き場の分け方（docs/nd-factory/deploy-batching.md の「反映の要るマージ」）

describe("反映の要る置き場", () => {
  it("リポジトリのどのファイルも、反映の要る・要らないのどちらかに分けてある。落ちたら DEPLOY_PATHS か NO_DEPLOY_PATHS に足す（迷うものは要る側）", () => {
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter((path) => path !== "");
    expect(files.length).toBeGreaterThan(1000);
    expect(files.filter((path) => deployNeeded(path) === undefined)).toEqual([]);
  });

  it.each(["new-place/a.ts", "new-root-file.json", "apps/web/new-place/a.ts", "infra/new-place/a.ts"])("分けていない置き場の %s は、どちらにも当たらない", (path) => {
    expect(deployNeeded(path)).toBeUndefined();
  });

  it.each([
    ["apps/web/index.html", true],
    ["apps/nd-runtime/session/base.sh", true],
    ["packages/contracts/generated/a/b.json", true],
    ["infra/lib/app-stack.ts", true],
    ["infra/data-loss-approvals.json", true],
    ["tools/checks/src/ndf-contract-check.ts", true],
    [".node-version", true],
    ["docs/operations/setup.md", true],
    ["docs/nd-factory/plan.md", false],
    ["apps/web/test/a.test.ts", false],
    ["apps/web/e2e/a.spec.ts", false],
    ["infra/test/support.ts", false],
    ["tools/checks/src/deploy-now.ts", false],
    [".github/workflows/ci.yml", false],
    ["AGENTS.md", false],
  ])("%s の反映の要否は %s", (path, needed) => {
    expect(deployNeeded(path)).toBe(needed);
  });

  it("フロントのヘルプに載る、このリポジトリの文書と、その画像と、目次の 2 つのファイルは、すべて反映の要る側", () => {
    const documents = helpPage.parse(JSON.parse(readFileSync(join(ROOT, HELP_PAGE_PATH), "utf8"))).documents.filter(({ repository }) => repository === undefined);
    const images = documents.flatMap(({ path }) =>
      [...readFileSync(join(ROOT, path), "utf8").matchAll(/!\[[^\]]*\]\(([^)\s]+)|<img\b[^>]*?\bsrc="([^"]+)"/g)]
        .map(([, markdown, html]) => markdown ?? html ?? "")
        .filter((src) => !/^[a-z]+:/.test(src))
        .map((src) => posix.join(posix.dirname(path), src)),
    );
    expect(documents.length).toBeGreaterThan(0);
    expect(images.length).toBeGreaterThan(0);
    expect([HELP_PATH, HELP_PAGE_PATH, ...documents.map(({ path }) => path), ...images].filter((path) => deployNeeded(path) !== true)).toEqual([]);
  });

  it("CodePipeline の始まりの条件に書ける 8 つに収まる", () => {
    expect(DEPLOY_PATHS.length).toBeLessThanOrEqual(8);
  });
});
