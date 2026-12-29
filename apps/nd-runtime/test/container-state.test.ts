import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { openContainerState } from "../src/container-state.ts";

// nd ランタイムのコンテナの部分の状態（#3285）

const POSITIONS = { name: "positions", schema: z.strictObject({ offsets: z.record(z.string(), z.int()) }) };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-state-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("コンテナの部分の状態", () => {
  it("起き直した後に、最後に書いた状態を読み直せる。まだ書いていなければ null", async () => {
    const state = await openContainerState(root);
    expect(await state.read(POSITIONS)).toBeNull();
    await state.write(POSITIONS, { offsets: { a: 1 } });
    await state.write(POSITIONS, { offsets: { a: 2 } });
    expect(await (await openContainerState(root)).read(POSITIONS)).toEqual({ offsets: { a: 2 } });
  });

  it.each([
    ["途中で切れた JSON", '{"offsets":{"a"'],
    ["空のファイル", ""],
    ["形の違う JSON", '{"offsets":[]}'],
    ["JSON でないバイト列", "\0\0\0"],
  ])("%s を読んでも落ちずに null を返し、書き直せる", async (_, content) => {
    await writeFile(join(root, "positions.json"), content);
    const state = await openContainerState(root);
    expect(await state.read(POSITIONS)).toBeNull();
    await state.write(POSITIONS, { offsets: { a: 3 } });
    expect(await state.read(POSITIONS)).toEqual({ offsets: { a: 3 } });
  });

  it("書く途中で切れても前の状態を読め、残った書きかけは次に開いたときに消す", async () => {
    await (await openContainerState(root)).write(POSITIONS, { offsets: { a: 1 } });
    await writeFile(join(root, "positions.json.7.1.tmp"), '{"offsets":{"a"');
    const state = await openContainerState(root);
    expect(await state.read(POSITIONS)).toEqual({ offsets: { a: 1 } });
    expect(await readdir(root)).toEqual(["positions.json"]);
  });

  it("書けなかったときは、前の中身を残す", async () => {
    const state = await openContainerState(root);
    await state.write(POSITIONS, { offsets: { a: 1 } });
    const before = await readFile(join(root, "positions.json"), "utf8");
    await expect(state.write(POSITIONS, { offsets: { a: 1.5 } })).rejects.toThrow();
    expect(await readFile(join(root, "positions.json"), "utf8")).toBe(before);
  });
});
