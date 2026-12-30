import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// 同時に流す静的解析の本数 lint_slots（#3692）。形は NDF の resources.schema.json が決める。
// suite の名前が .ndf/project.json とずれると、NDF は誤りを出さずに型検査を待たせなくなる
const read = (path: string) => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")) as unknown;
const { lint_slots } = read(".ndf/resources.json") as { lint_slots: { max_runs: number; suites: string[] } };
const { test } = read(".ndf/project.json") as { test: { suites: { name: string; kind?: string }[] } };

describe("resources.lint_slots", () => {
  it("型検査だけを、同時に 1 本までにする", () => {
    expect(lint_slots).toEqual({ max_runs: 1, suites: ["typecheck"] });
  });

  it("待たせる suite の名前が、.ndf/project.json の静的解析の suite にある", () => {
    const lintSuites = test.suites.filter(({ kind }) => kind === "lint").map(({ name }) => name);
    expect(lint_slots.suites.filter((name) => !lintSuites.includes(name))).toEqual([]);
  });
});
