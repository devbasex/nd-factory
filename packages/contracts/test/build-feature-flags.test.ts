import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildFeatureFlags } from "../scripts/build-feature-flags.ts";
import { FEATURE_FLAG_NAMES } from "../src/feature-flags.ts";

const FLAG = { order: 10, description: "見本", descriptionKey: "feature_flag.sample", defaultValue: true, kind: "release", removeBy: "2027-03-21", issue: "#7" };

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function place(files: Record<string, object>): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "feature-flags-"));
  await mkdir(join(dir, "data/feature-flags"), { recursive: true });
  await mkdir(join(dir, "src"));
  for (const [name, flag] of Object.entries(files)) await writeFile(join(dir, "data/feature-flags", `${name}.json`), JSON.stringify(flag));
  return dir;
}

describe("buildFeatureFlags（#2852）", () => {
  it("コミットした生成物が、置いたトグルのファイルと一致する", async () => {
    await expect(buildFeatureFlags("check")).resolves.toBeUndefined();
  });

  it("使う側に見える並びは、ファイルの名前の順でなく、足した順のまま", () => {
    expect(FEATURE_FLAG_NAMES.slice(0, 4)).toEqual(["notice.web_push", "notice.slack", "onboarding", "mission_scenarios"]);
  });

  it("トグルのファイルを 1 つ置くと、ほかのファイルを変えずに番号の順で入り、同じ番号は名前の順に並ぶ", async () => {
    const work = await place({ zeta: FLAG, "beta.two": { ...FLAG, order: 20, kind: "ops", removeBy: null }, alpha: { ...FLAG, order: 20, defaultValue: false, offReason: "まだ通して使えない" } });
    await expect(buildFeatureFlags("check", work)).rejects.toThrow("生成物が古い");
    await buildFeatureFlags("write", work);
    const text = await readFile(join(work, "src/feature-flags.generated.ts"), "utf8");
    expect([...text.matchAll(/^ {2}"([^"]+)": /gm)].map((match) => match[1])).toEqual(["zeta", "alpha", "beta.two"]);
    expect(text).toContain(`"beta.two": { descriptionKey: "feature_flag.sample", defaultValue: true, kind: "ops", removeBy: null, issue: "#7" },`);
    await expect(buildFeatureFlags("check", work)).resolves.toBeUndefined();
  });

  it.each([
    ["Off なのに理由が無い", "sample", { ...FLAG, defaultValue: false }, "offReason"],
    ["On なのに Off の理由が残っている", "sample", { ...FLAG, offReason: "まだ通して使えない" }, "offReason"],
    ["リリースのトグルに片付けの期限が無い", "sample", { ...FLAG, removeBy: null }, "removeBy"],
    ["説明が無い", "sample", { ...FLAG, description: undefined }, "description"],
    ["先に要るトグルの定義が無い", "sample", { ...FLAG, requires: "missing" }, "missing"],
    ["ファイルの名前が形に合わない", "Sample", FLAG, "Sample.json"],
  ])("%s なら、黙って落とさず生成を止める", async (_, name, flag, message) => {
    await expect(buildFeatureFlags("write", await place({ [name]: flag }))).rejects.toThrow(message);
  });
});
