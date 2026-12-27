import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildLocalParts } from "../scripts/build-local-parts.ts";
import { createLocalHandlers, createLocalMachineRoutes } from "../src/modules/local/index.ts";

const PARTS = new URL("../src/modules/local/parts/", import.meta.url);
const INPUTS = `export const machineRoutes = (_deps: LocalDeps) => ({});\n\nexport const handlers = (_deps: LocalDeps) => ({});\n\nexport const TARGETLESS_OPERATIONS = ["local_inputs.list"] as const;\n`;

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function place(files: Record<string, string>): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "local-parts-"));
  await mkdir(join(dir, "parts"));
  for (const [file, text] of Object.entries(files)) await writeFile(join(dir, "parts", file), text);
  return dir;
}

describe("buildLocalParts（#2852）", () => {
  it("コミットした生成物が、置いた領域のファイルと一致する", async () => {
    await expect(buildLocalParts("check")).resolves.toBeUndefined();
  });

  it("2 つの領域が同じ操作か部品を持たない（後に集めた方が黙って勝たない）", async () => {
    const parts = await Promise.all((await readdir(PARTS)).map(async (file) => (await import(new URL(file, PARTS).href)) as { handlers?: (deps: object) => object; machineRoutes?: (deps: object) => object }));
    const names = (of: "handlers" | "machineRoutes") => parts.flatMap((part) => Object.keys(part[of]?.({}) ?? {})).sort();
    expect(names("handlers")).toContain("local_sessions.list");
    expect(names("handlers")).toEqual(Object.keys(createLocalHandlers({})).sort());
    expect(names("machineRoutes")).toEqual(Object.keys(createLocalMachineRoutes({})).sort());
  });

  it("領域のファイルを 1 つ置くと、ほかのファイルを変えずに、書き出したものだけが一覧へ入る", async () => {
    const work = await place({ "inputs.ts": INPUTS });
    await buildLocalParts("write", work);
    await writeFile(join(work, "parts", "sample-notes.ts"), "export const handlers = (_deps: LocalDeps) => ({});\n");
    await expect(buildLocalParts("check", work)).rejects.toThrow("生成物が古い");
    await buildLocalParts("write", work);
    const text = await readFile(join(work, "parts.generated.ts"), "utf8");
    expect(text).toContain(`import * as sampleNotes from "./parts/sample-notes.ts";`);
    expect(text).toContain("  ...inputs.handlers(deps),\n  ...sampleNotes.handlers(deps),\n");
    expect(text).toContain("  ...inputs.TARGETLESS_OPERATIONS,\n];");
    expect(text).not.toContain("sampleNotes.machineRoutes");
    await expect(buildLocalParts("check", work)).resolves.toBeUndefined();
  });

  it.each([
    ["書き出しの名前を間違えた", { "notes.ts": "export const handler = () => ({});\n" }, "handler"],
    ["何も書き出さない", { "notes.ts": "const handlers = {};\n" }, "書き出しが無い"],
    ["ファイルの名前が形に合わない", { "Notes.ts": INPUTS }, "Notes.ts"],
  ])("%s なら、黙って落とさず生成を止める", async (_, files, message) => {
    await expect(buildLocalParts("write", await place(files as Record<string, string>))).rejects.toThrow(message);
  });
});
