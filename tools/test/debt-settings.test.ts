import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 断片から組み立てる session.sh を負債の測定に入れると、断片との一致がすべて重複に数えられる（#2946）
const root = fileURLToPath(new URL("../../", import.meta.url));
const { debt } = JSON.parse(readFileSync(new URL("../../.ndf/release.json", import.meta.url), "utf8")) as { debt: { exclude: string[] } };

describe("負債の測定の範囲", () => {
  it("組み立てた session.sh だけを外し、断片は測定に残す", () => {
    // NDF と同じ形の pathspec で、外れるファイルを git に答えさせる
    const excluded = execFileSync("git", ["ls-files", "--", ...debt.exclude.map((form) => `:(glob)${form}`)], { cwd: root, encoding: "utf8" });
    expect(excluded.trim().split("\n")).toEqual(["apps/nd-runtime/session/session.sh"]);
  });
});
