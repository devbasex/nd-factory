import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildMachineEndpoint } from "../scripts/build-machine-endpoint.ts";
import { MACHINE_ENDPOINT_OPERATIONS, RUNTIME_FEATURES } from "../src/operations/machine-endpoint.ts";

const OUTPUT = "src/operations/machine-endpoint.generated.ts";
const HEARTBEATS = `import { ownedBy } from "../marks.ts";\nconst { self } = ownedBy("#7");\nexport const HEARTBEATS_OPERATIONS = [self("machine", "machine.heartbeats.create", "write")] as const;\n`;
const FEATURE = JSON.stringify({ announced: true, description: "見本" });

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function place(files: Record<string, string>): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "machine-endpoint-"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
}

describe("buildMachineEndpoint（#2852）", () => {
  it("コミットした生成物が、置いた領域と機能のファイルと一致する", async () => {
    await expect(buildMachineEndpoint("check")).resolves.toBeUndefined();
  });

  it("今の nd ランタイムが知らせる機能は、置いたファイルのうち、前の版だけが知らせる github_check と、まだ扱えない local_environment_serve を除く全部", async () => {
    const files = await readdir(new URL("../data/runtime-features", import.meta.url));
    const names = files.map((file) => file.replace(".json", "")).filter((name) => !["github_check", "local_environment_serve"].includes(name));
    expect(names).toEqual(expect.arrayContaining(["editor", "front_check", "approval_refusals", "refusal_result", "machine_status"]));
    expect([...RUNTIME_FEATURES].sort()).toEqual(names.sort());
  });

  it("マシンの経路の操作は、どれも 1 度だけ入る", () => {
    const names = MACHINE_ENDPOINT_OPERATIONS.map((op) => op.name);
    expect(names).toContain("machine.heartbeats.create");
    expect(new Set(names).size).toBe(names.length);
  });

  it("領域と機能のファイルを 1 つずつ置くと、ほかのファイルを変えずに一覧へ入る", async () => {
    const work = await place({
      "src/operations/machine/heartbeats.ts": HEARTBEATS,
      "src/operations/machine/shared.ts": "export const shared = 1;\n",
      "src/operations/machine/sample-reports.ts": "export const SAMPLE_REPORTS_OPERATIONS = [] as const;\n",
      "data/runtime-features/images.json": FEATURE,
      "data/runtime-features/sample.json": JSON.stringify({ announced: false, description: "先に名前だけを足す" }),
    });
    await expect(buildMachineEndpoint("check", work)).rejects.toThrow("生成物が古い");
    await buildMachineEndpoint("write", work);
    const text = await readFile(join(work, OUTPUT), "utf8");
    expect(text).toContain(`import { SAMPLE_REPORTS_OPERATIONS } from "./machine/sample-reports.ts";`);
    expect(text).toContain(`export * from "./machine/shared.ts";`);
    expect(text).toContain("= [\n  ...HEARTBEATS_OPERATIONS,\n  ...SAMPLE_REPORTS_OPERATIONS,\n] as const;");
    // announced が false の名前は、知らせる一覧に入れず、API が見る名前の型にだけ入れる
    expect(text).toContain(`RUNTIME_FEATURES = [\n  "images",\n] as const;`);
    expect(text).toContain(`  | "sample";`);
    await expect(buildMachineEndpoint("check", work)).resolves.toBeUndefined();
  });

  it.each([
    ["操作の並びの名前が領域と合わない", { "src/operations/machine/pings.ts": HEARTBEATS }, "PINGS_OPERATIONS"],
    ["機能の announced が無い", { "data/runtime-features/images.json": JSON.stringify({ description: "見本" }) }, "images"],
    ["機能のファイルの名前が形に合わない", { "data/runtime-features/Images.json": FEATURE }, "Images.json"],
  ])("%s なら、黙って落とさず生成を止める", async (_, files, message) => {
    const work = await place({ "src/operations/machine/heartbeats.ts": HEARTBEATS, "data/runtime-features/editor.json": FEATURE, ...(files as Record<string, string>) });
    await expect(buildMachineEndpoint("write", work)).rejects.toThrow(message);
  });
});
