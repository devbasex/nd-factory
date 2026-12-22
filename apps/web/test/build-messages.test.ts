// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildMessages } from "../scripts/build-messages.ts";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function place(files: Record<string, unknown>): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "messages-"));
  for (const [path, tree] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), JSON.stringify(tree));
  }
  return dir;
}

const generated = (work: string): string => join(work, "messages.generated.ts");

describe("buildMessages（#1915）", () => {
  it("コミットした生成物が、置いた翻訳のファイルと一致する", async () => {
    await expect(buildMessages("check")).resolves.toBeUndefined();
  });

  it("残りのファイルと領域のファイルを言語ごとに合わせ、同じ親のキーへ別々のファイルから足せる", async () => {
    const work = await place({
      "ja.json": { app: { name: "見本" }, errors: { title: "失敗", reason: { rest: "残り" } } },
      "en.json": { app: { name: "Sample" } },
      "messages/ja/settings/auth-setup.json": { settings: { authSetup: { title: "認証" } }, errors: { reason: { auth_failed: "認証の失敗" } } },
      "messages/ja/settings/team.json": { settings: { team: { title: "チーム" } }, errors: { reason: { team_full: "満員" } } },
      "messages/en/settings/team.json": { settings: { team: { title: "Team" } } },
    });
    await buildMessages("write", work);
    const { ja, en } = (await import(/* @vite-ignore */ pathToFileURL(generated(work)).href)) as Record<string, unknown>;
    expect(ja).toEqual({
      app: { name: "見本" },
      errors: { title: "失敗", reason: { rest: "残り", auth_failed: "認証の失敗", team_full: "満員" } },
      settings: { authSetup: { title: "認証" }, team: { title: "チーム" } },
    });
    expect(en).toEqual({ app: { name: "Sample" }, settings: { team: { title: "Team" } } });
  });

  it.each([
    ["同じ葉のキー", { settings: { title: "設定" } }],
    ["片方では親になっているキー", { settings: { title: { long: "設定" } } }],
  ])("%sが 2 つのファイルにあれば、キーとファイルを挙げて止め、何も書かない", async (_name, tree) => {
    const work = await place({ "ja.json": { settings: { title: "設定" } }, "messages/ja/settings/common.json": tree });
    await expect(buildMessages("write", work)).rejects.toThrow("settings.title が重なっている: ja.json, messages/ja/settings/common.json");
    await expect(readFile(generated(work))).rejects.toThrow("ENOENT");
  });

  it("領域のディレクトリに入れていないファイルを、読み飛ばさずに止める", async () => {
    const work = await place({ "ja.json": {}, "messages/ja/settings.json": {} });
    await expect(buildMessages("write", work)).rejects.toThrow("messages/ja/settings.json");
  });

  it("ファイルを足すと check が落ち、文を直すだけなら落ちない", async () => {
    const work = await place({ "ja.json": { app: { name: "見本" } } });
    await buildMessages("write", work);
    await writeFile(join(work, "ja.json"), JSON.stringify({ app: { name: "別の見本" } }));
    await expect(buildMessages("check", work)).resolves.toBeUndefined();
    await mkdir(join(work, "messages/ja/home"), { recursive: true });
    await writeFile(join(work, "messages/ja/home/common.json"), JSON.stringify({ home: { title: "ホーム" } }));
    await expect(buildMessages("check", work)).rejects.toThrow("messages.generated.ts");
  });
});
