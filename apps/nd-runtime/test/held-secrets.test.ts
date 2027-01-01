import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCommandRunner } from "../src/command.ts";
import { heldSweepScript, holdValue, keepHeld, readHeldValue, readHoldArgs } from "../src/held-secrets.ts";
import { ndSettingsCommand } from "../src/setting-plans.ts";
import { fakeIo } from "./support.ts";

// 預けた値の置き方（docs/nd-factory/mission-setting-plans.md の「預けた値を使う登録の案」）。役とトグルと、確定した後の送りは setting-plans-run.test.ts が見る

const VALUE = "example-held-value-0001";
const HELD = "hld_01890a5d-ac96-774b-bcce-000000000001";
let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-held-"));
  dir = join(root, "held");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const fileOf = async (content: string | Buffer): Promise<string> => {
  const path = join(root, "source");
  await writeFile(path, content);
  return path;
};
const heldFiles = async (): Promise<string[]> => await readdir(dir).catch(() => []);
/** content を標準出力に出すコマンド */
const printing = async (content: string) => ({ command: "cat", args: [await fileOf(content)] });
async function heldValue(result: Awaited<ReturnType<typeof holdValue>>): Promise<string> {
  if ("refusal" in result) throw new Error(result.refusal);
  return await readFile(join(dir, result.held), "utf8");
}

describe("値を預ける", () => {
  it("コマンドの出力は末尾の改行を 1 つだけ落とし、ファイルはそのまま預ける。持ち主だけが読める", async () => {
    const fromCommand = await holdValue(await printing(`${VALUE}\n\n`), dir);
    expect(await heldValue(fromCommand)).toBe(`${VALUE}\n`);
    const fromFile = await holdValue({ file: await fileOf(`${VALUE}\n`) }, dir);
    expect(fromFile).toEqual({ held: expect.stringMatching(/^hld_/), held_bytes: VALUE.length + 1 });
    expect(await heldValue(fromFile)).toBe(`${VALUE}\n`);
    expect((await stat(join(dir, "held" in fromFile ? fromFile.held : ""))).mode & 0o777).toBe(0o600);
  });

  it("上限ちょうどは預けられ、1 バイトでも超えるか空なら預けない。大きさはバイトで数える", async () => {
    const full = `${"あ".repeat(10_922)}ab`;
    expect(Buffer.byteLength(full)).toBe(SECRET_VALUE_MAX_BYTES);
    expect(await holdValue({ file: await fileOf(full) }, dir)).toMatchObject({ held_bytes: SECRET_VALUE_MAX_BYTES });
    expect(await holdValue(await printing(`${full}\n`), dir)).toMatchObject({ held_bytes: SECRET_VALUE_MAX_BYTES });
    expect(await heldFiles()).toHaveLength(2);
    for (const source of [{ file: await fileOf(`${full}c`) }, await printing(`${full}c`)]) expect(await holdValue(source, dir)).toEqual({ refusal: "hold_value_too_large" });
    for (const source of [{ file: await fileOf("") }, await printing("")]) expect(await holdValue(source, dir)).toEqual({ refusal: "hold_value_empty" });
    expect(await holdValue(await printing("\n"), dir)).toEqual({ refusal: "hold_value_empty" });
    expect(await heldFiles()).toHaveLength(2);
  });

  it("登録すると変わってしまう、UTF-8 でない値と NUL のある値は預けない", async () => {
    for (const bytes of [Buffer.from([0xff, 0xfe, 0x41]), Buffer.from("a\0b")]) expect(await holdValue({ file: await fileOf(bytes) }, dir)).toEqual({ refusal: "hold_value_not_text" });
    expect(await heldFiles()).toEqual([]);
  });

  it("コマンドが失敗したら預けず、終了コードだけを返す。始められないコマンドと読めないファイルも、書かれた文字を返さない", async () => {
    const path = await fileOf(VALUE);
    expect(await holdValue({ command: "sh", args: ["-c", `cat "${path}"; cat "${path}" >&2; exit 7`] }, dir)).toEqual({ refusal: "hold_command_failed", detail: "終了コード: 7" });
    expect(await holdValue({ command: VALUE, args: [] }, dir)).toEqual({ refusal: "hold_command_not_started" });
    expect(await holdValue({ file: join(root, VALUE) }, dir)).toEqual({ refusal: "hold_file_unreadable" });
    expect(await heldFiles()).toEqual([]);
  });

  it("メモリの上の置き場が無いコンテナでは、作らずに断る", async () => {
    expect(await holdValue({ file: await fileOf(VALUE) }, join(root, "no-tmpfs", "held"))).toEqual({ refusal: "hold_place_unavailable" });
    expect(await readdir(root)).toEqual(["source"]);
  });
});

describe("hold の引数", () => {
  it("コマンドかファイルのどちらか 1 つを受ける。コマンドの引数は読み替えない", () => {
    expect(readHoldArgs(["--name", "ACME_KEY", "--", "openssl", "rand", "--", "-hex", "32"])).toEqual({ command: "openssl", args: ["rand", "--", "-hex", "32"] });
    expect(readHoldArgs(["--name", "ACME_KEY", "--from", "/tmp/key"])).toEqual({ file: "/tmp/key" });
  });

  it.each([
    ["名前の後ろ", ["--name", "ACME_KEY", VALUE]],
    ["無い指定", ["--name", "ACME_KEY", "--value", VALUE]],
    ["無い指定の =", ["--name", "ACME_KEY", `--value=${VALUE}`]],
    ["名前", ["--name", VALUE, "--", "true"]],
    ["echo の引数", ["--name", "ACME_KEY", "--", "echo", VALUE]],
    ["printf の引数", ["--name", "ACME_KEY", "--", "/usr/bin/printf", "%s", VALUE]],
    ["コマンドとファイルの両方", ["--name", "ACME_KEY", "--from", VALUE, "--", "true"]],
    ["コマンドの無い --", ["--name", "ACME_KEY", "--"]],
  ])("値を引数に書いたら、写さずに断る: %s", async (_name, args) => {
    const inside = fakeIo({ home: root });
    expect(await ndSettingsCommand(["hold", ...args], inside.io, { relayRoot: join(root, "relay"), heldDir: dir })).toBe(2);
    expect(inside.out).toEqual([]);
    expect(inside.err.join("\n")).toMatch(/値を引数に書く形は無く.*打ってください/);
    expect(inside.err.join("\n")).not.toContain(VALUE);
    expect(await heldFiles()).toEqual([]);
  });
});

describe("預けた値の期限と読み取り", () => {
  const sweep = async () => await createCommandRunner("sh")(["-c", heldSweepScript(dir)]);
  const age = async (minutes: number): Promise<void> => {
    const at = new Date(Date.now() - minutes * 60_000);
    await utimes(join(dir, HELD), at, at);
  };
  beforeEach(async () => {
    await mkdir(dir);
    await writeFile(join(dir, HELD), VALUE);
  });

  it("案の期限（1 日）までは残り、過ぎると消える。案を出すと、そこから数え直す", async () => {
    await age(24 * 60);
    await sweep();
    expect(await heldFiles()).toEqual([HELD]);
    await age(25 * 60);
    await keepHeld(HELD, dir);
    await sweep();
    expect(await heldFiles()).toEqual([HELD]);
    await age(25 * 60);
    await sweep();
    expect(await heldFiles()).toEqual([]);
  });

  it("止まったコンテナの値は無いとし、Docker に聞けないか読めないときは、無いと言わない", async () => {
    expect(await readHeldValue("gone", { held: HELD })).toEqual({ index: 0, problem: "held_value_missing" });
    expect(await readHeldValue("unknown", { held: HELD })).toEqual({ index: 0, problem: "unreadable" });
    expect(await readHeldValue({ run: async () => await Promise.reject(new Error("docker")) }, { held: HELD })).toEqual({ index: 0, problem: "unreadable" });
  });
});
