import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pruneImages, putImage } from "../src/message-images.ts";

// 共有ディレクトリの画像の置き方と片付け。取って渡す流れは run.test.ts が見る

const INPUT = "inp_0190a0b0-0000-7000-8000-000000000001";
const DAY_MS = 86_400_000;
const FILE = { number: 1, extension: "png", body: Buffer.from("png").toString("base64") } as const;

let tmp: string;
let relay: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "nd-images-"));
  relay = join(tmp, "relay");
  await mkdir(relay);
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

describe("putImage", () => {
  it("本人だけが読める権限で書き、そのパスを返す", async () => {
    const path = await putImage(relay, relay, INPUT, FILE);
    expect(path).toBe(join(relay, "images", INPUT, "1.png"));
    expect((await stat(path!)).mode & 0o777).toBe(0o600);
  });

  it.each(["images", `images/${INPUT}`])("置き場（%s）がリンクなら、リンクの先に書かない", async (name) => {
    const outside = join(tmp, "outside");
    await mkdir(outside);
    if (name !== "images") await mkdir(join(relay, "images"));
    await symlink(outside, join(relay, name));
    expect(await putImage(relay, relay, INPUT, FILE)).toBeNull();
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("pruneImages", () => {
  it("書いてから 7 日を過ぎた画像だけを消す", async () => {
    const now = Date.now();
    const other = INPUT.replace(/1$/, "2");
    for (const [id, days] of [[INPUT, 7.1], [other, 6.9]] as const) {
      await putImage(relay, relay, id, FILE);
      const at = new Date(now - days * DAY_MS);
      await utimes(join(relay, "images", id), at, at);
    }
    await pruneImages(relay, now);
    expect(await readdir(join(relay, "images"))).toEqual([other]);
  });

  it("置き場が無ければ何もせず、リンクなら先を消さない", async () => {
    await pruneImages(relay, Date.now());
    const outside = join(tmp, "outside");
    await mkdir(join(outside, "old"), { recursive: true });
    await symlink(outside, join(relay, "images"));
    await pruneImages(relay, Date.now() + 30 * DAY_MS);
    expect(existsSync(join(outside, "old"))).toBe(true);
  });
});
