import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { version as latest } from "virtual:nd-browser-extension";
import { type ExtensionFolder, writeExtension } from "../src/app/extension-folder.ts";
import { fakeFolder, OLD_EXTENSION, textsOf } from "./support/fake-folder.ts";

// 拡張機能をフォルダーに書く（docs/nd-factory/detail/browser-extension.md の「フォルダーに書いて更新する」）。
// 本物のフォルダーと Chromium では e2e/local-browsers.spec.ts が見る。ここでは、本物では起こせない失敗を起こす

const NEW_EXTENSION: Record<string, string> = {
  "manifest.json": JSON.stringify({ name: "__MSG_name__", version: latest }),
  "background.js": "new background",
  "_locales/ja/messages.json": JSON.stringify({ name: { message: "nd-factory Chrome 接続（新）" } }),
  "_locales/en/messages.json": "{}",
  "assets/shared-new.js": "new shared",
};
const zip = zipSync(Object.fromEntries(Object.entries(NEW_EXTENSION).map(([name, text]) => [name, new TextEncoder().encode(text)])));
const download = async () => zip;
const write = (folder: ReturnType<typeof fakeFolder>, task: "install" | "update") => writeExtension(folder.handle as unknown as ExtensionFolder, task, download);

describe("拡張機能のフォルダーに書く", () => {
  it("古いファイルを置き換え、もう使わない束ねたファイルを消し、利用者のファイルは残す", async () => {
    const folder = fakeFolder({ ...OLD_EXTENSION, "memo.txt": "mine" });
    expect(await write(folder, "update")).toBe("written");
    expect(textsOf(folder)).toEqual({ ...NEW_EXTENSION, "memo.txt": "mine" });
    expect(folder.closed.at(-1)).toBe("manifest.json");
  });

  it("空のフォルダーには、初めて入れるときだけ書く。OS が作るファイルだけなら空とみなす", async () => {
    const folder = fakeFolder({ ".DS_Store": "" });
    expect(await write(folder, "update")).toBe("foreign");
    expect(textsOf(folder)).toEqual({ ".DS_Store": "" });
    expect(await write(folder, "install")).toBe("written");
    expect(textsOf(folder)).toEqual({ ...NEW_EXTENSION, ".DS_Store": "" });
  });

  it.each<{ name: string; files: Record<string, string> }>([
    { name: "書類のフォルダー", files: { "report.txt": "mine" } },
    { name: "ほかの拡張機能", files: { "manifest.json": JSON.stringify({ name: "__MSG_name__", version: "1.0" }), "_locales/ja/messages.json": JSON.stringify({ name: { message: "acme" } }) } },
    { name: "壊れたマニフェスト", files: { "manifest.json": "{" } },
    { name: "中にフォルダーだけがあるもの", files: { ".git/config": "" } },
  ])("$nameには、何も書かない", async ({ files }) => {
    for (const task of ["install", "update"] as const) {
      const folder = fakeFolder(files);
      expect(await write(folder, task)).toBe("foreign");
      expect(textsOf(folder)).toEqual(files);
      expect(folder.closed).toEqual([]);
    }
  });

  it("もう新しいバージョンが書いてあれば、書き直さない", async () => {
    const folder = fakeFolder(NEW_EXTENSION);
    expect(await write(folder, "update")).toBe("written");
    expect(folder.closed).toEqual([]);
  });

  const steps = Object.keys(NEW_EXTENSION);
  it.each(steps.flatMap((path) => (["write", "close"] as const).map((step) => ({ path, step }))))("$path の $step で失敗したら、前のファイルに戻す", async ({ path, step }) => {
    for (const [task, files] of [["update", OLD_EXTENSION], ["install", {}]] as const) {
      const folder = fakeFolder(files, { path, step });
      await expect(write(folder, task)).rejects.toThrow("disk");
      expect(textsOf(folder)).toEqual(files);
      expect(folder.folders()).toEqual(fakeFolder(files).folders());
      // 失敗の後も、同じフォルダーにもう一度書ける
      expect(await write(folder, task)).toBe("written");
      expect(textsOf(folder)).toEqual(NEW_EXTENSION);
    }
  });

  it("書き込みの許可が無ければ聞き、断られたら何も書かない", async () => {
    const folder = fakeFolder(OLD_EXTENSION);
    Object.assign(folder.permission, { now: "prompt", answer: "denied" });
    await expect(write(folder, "update")).rejects.toThrow();
    expect(textsOf(folder)).toEqual(OLD_EXTENSION);
    folder.permission.answer = "granted";
    expect(await write(folder, "update")).toBe("written");
    expect(JSON.parse(textsOf(folder)["manifest.json"]!)).toMatchObject({ version: latest });
  });
});
