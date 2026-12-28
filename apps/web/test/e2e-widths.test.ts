// @vitest-environment node
import { existsSync } from "node:fs";
import type { PlaywrightTestConfig } from "@playwright/test";
import { describe, expect, it } from "vitest";
import e2e from "../playwright.config.ts";
import speed from "../playwright.speed.config.ts";

// 幅の枠が打つ spec（docs/nd-factory/detail/ci-e2e.md の「幅の枠」）

const matchOf = (config: PlaywrightTestConfig, name: string) => {
  const project = config.projects?.find((p) => p.name === name);
  return project === undefined ? undefined : ([project.testMatch ?? []].flat() as string[]);
};

describe("e2e の幅の枠", () => {
  it("desktop は外すもののほかをすべて打ち、phone と tablet は名指しした spec だけを打つ", () => {
    expect(matchOf(e2e, "desktop")).toEqual([]);
    for (const width of ["phone", "tablet"]) {
      const specs = matchOf(e2e, width) ?? [];
      expect(specs).toEqual(expect.arrayContaining(["**/budget.spec.ts", "**/routes.spec.ts", "**/session-control.spec.ts"]));
      expect(specs).not.toContain("**/matrix.spec.ts");
      // 名前を変えた spec や消した spec が一覧に残ると、その幅で打たないまま気づけない
      expect(specs.filter((spec) => !existsSync(new URL(spec.replace("**/", "../e2e/"), import.meta.url)))).toEqual([]);
    }
  });

  it("表示の速さの e2e は、読むコードが幅で変わる spec だけを phone でも打つ", () => {
    expect(matchOf(speed, "desktop")).toEqual([]);
    expect(matchOf(speed, "phone")).toEqual(["**/panel-layout-bundle.spec.ts"]);
    expect(matchOf(speed, "tablet")).toBeUndefined();
  });
});
