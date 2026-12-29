import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { imageFindings, reportOf } from "../checks/src/docs-images.ts";
import type { GitRun } from "../checks/src/e2e-scope.ts";

// docs/ に足した画像の検査の単体テスト（#3415）。偽の git だけを使い、子プロセスを起こさない

/** 画像のパス → 中身の blob */
type Images = Record<string, string>;

const tree = (images: Images) =>
  Object.entries(images)
    .map(([path, blob]) => `100644 blob ${blob}\t${path}\0`)
    .join("");

/** 基点 b・先端 h・分岐点 f の偽の git */
const repo =
  (before: Images, after: Images): GitRun =>
  (args) => {
    const answers: Record<string, string> = {
      "merge-base b h": "f\n",
      "ls-tree -r -z f -- docs/": tree(before),
      "ls-tree -r -z h -- docs/": tree(after),
    };
    const stdout = answers[args.join(" ")];
    return stdout === undefined ? { status: 128, stdout: "" } : { status: 0, stdout };
  };

const OLD = { "docs/a/old.png": "1" };

describe("docs/ に足した画像", () => {
  it.each<[string, Images, Images]>([
    ["前からある PNG", OLD, OLD],
    ["新しい WebP", OLD, { ...OLD, "docs/a/new.webp": "2" }],
    ["中身を変えずに移した PNG", OLD, { "docs/b/old.png": "1" }],
    ["前からある同じ中身の 2 枚", { ...OLD, "docs/b/old.png": "1" }, { ...OLD, "docs/b/old.png": "1" }],
    ["Chrome ウェブストアへ出す PNG", {}, { "docs/operations/browser-extension-store/promo.png": "2" }],
    ["画像でないファイル", {}, { "docs/a.md": "2", "docs/b.md": "2" }],
  ])("%sは落とさない", (_, before, after) => {
    expect(imageFindings(repo(before, after), "b", "h")).toEqual([]);
  });

  it.each<[string, Images, Images, string, string | null]>([
    ["新しい PNG", OLD, { ...OLD, "docs/a/new.png": "2" }, "docs/a/new.png", null],
    ["新しい JPEG", OLD, { ...OLD, "docs/a/new.JPG": "2" }, "docs/a/new.JPG", null],
    ["撮り直した PNG", OLD, { "docs/a/old.png": "2" }, "docs/a/old.png", null],
    ["前からある画像と同じ中身の画像", OLD, { "docs/a/copy.png": "1", ...OLD }, "docs/a/copy.png", "docs/a/old.png"],
    ["同じ中身の新しい 2 枚の後の方", {}, { "docs/a/x.webp": "2", "docs/b/x.webp": "2" }, "docs/b/x.webp", "docs/a/x.webp"],
  ])("%sを落とす", (_, before, after, path, sameAs) => {
    expect(imageFindings(repo(before, after), "b", "h")).toEqual([{ path, sameAs }]);
  });

  it("git が読めなければ、通さずに投げる", () => {
    expect(() => imageFindings(() => ({ status: 128, stdout: "" }), "b", "h")).toThrow();
  });
});

it("落ちたときに、画像ごとに代わりにすることを出す", () => {
  const report = reportOf([
    { path: "docs/a/new.png", sameAs: null },
    { path: "docs/a/copy.webp", sameAs: "docs/a/old.png" },
  ]);
  expect(report).toMatch(/docs\/a\/new\.png → .*WebP/);
  expect(report).toMatch(/docs\/a\/copy\.webp → .*docs\/a\/old\.png/);
});

it("ci.yml の check-static が、Pull Request で検査を打つ", () => {
  const ci = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")) as {
    jobs: { "check-static": { steps: { run?: string; if?: string; env?: Record<string, string> }[] } };
  };
  expect(ci.jobs["check-static"].steps.find(({ run }) => run?.includes("docs-images.ts"))).toMatchObject({
    if: "${{ github.event_name == 'pull_request' }}",
    env: {
      DIFF_BASE: "${{ github.event.pull_request.base.sha }}",
      DIFF_HEAD: "${{ github.event.pull_request.head.sha }}",
    },
    run: 'node tools/checks/src/docs-images.ts "$DIFF_BASE" "$DIFF_HEAD"',
  });
});
