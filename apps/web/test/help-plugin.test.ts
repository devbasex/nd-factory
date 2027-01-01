// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { build } from "vite";
import { pinnedRepository } from "@nd-factory/contracts/help-docs";
import { helpPlugin } from "../scripts/help-plugin.ts";

// ヘルプの目次と本文の組み立て（docs/nd-factory/help.md の「文書の出し方」）。GitHub の代わりに、手元の Git のリポジトリから取る

let dir: string;
let root: string;
let ndf: string;
let commit: string;

const write = (base: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  }
};
const git = (...args: string[]) => execFileSync("git", ["-C", ndf, "-c", "user.name=acme", "-c", "user.email=ops@example.com", ...args], { encoding: "utf8" }).trim();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nd-help-"));
  root = join(dir, "root");
  ndf = join(dir, "ndf");
  write(ndf, { "docs/b.md": '# NDF の本文\n\n<img src="images/b.png" alt="">\n', "docs/images/b.png": "ndf-image" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "a");
  commit = git("rev-parse", "HEAD");
  const row = { title: "題", summary: "説明", section: "使い方", covers: ["src/**"] };
  const values = { audience: "user", en: { title: "Title", summary: "Summary" } };
  const repository = "acme/ndf";
  write(root, {
    "docs/a.md": "# nd-factory の本文\n\n![図](a/a.png)\n![外](https://example.com/c.png)\n",
    "docs/a/a.png": "own-image",
    "docs/nd-factory/help.json": JSON.stringify({ version: 1, include: [], documents: [{ ...row, path: "docs/a.md" }, { ...row, repository, path: "docs/b.md" }] }),
    "docs/nd-factory/help-page.json": JSON.stringify({
      version: 1,
      source: { repository, commit, tag: "ndf--v1.2.3" },
      sections: [{ section: "使い方", id: "use", en: "Use" }],
      documents: [{ ...values, path: "docs/a.md", id: "a", first: true }, { ...values, repository, path: "docs/b.md", id: "b" }],
      external: [],
      excluded: [],
    }),
    "main.js": 'import { bodies, catalog, images, page } from "virtual:nd-help"; console.log(bodies, catalog, images, page);',
    "plain.js": "console.log(1);",
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OUT = "dist";
const buildFront = (entry = "main.js", url = ndf) =>
  build({ root, configFile: false, logLevel: "silent", plugins: [helpPlugin(root, url)], build: { outDir: OUT, rollupOptions: { input: join(root, entry) } } });
const built = () => readdirSync(join(root, OUT, "assets")).map((name) => readFileSync(join(root, OUT, "assets", name), "utf8")).join("\n");

it("目次と、両方のリポジトリの本文と画像を組み立てたファイルに入れる。外の URL の画像は取り込まない", async () => {
  await buildFront();
  for (const text of ["# nd-factory の本文", "# NDF の本文", "docs/b.md", "ndf--v1.2.3"]) expect(built()).toContain(text);
  const files = readdirSync(join(root, OUT, "assets")).filter((name) => name.endsWith(".png"));
  expect(files.map((name) => readFileSync(join(root, OUT, "assets", name), "utf8")).sort()).toEqual(["ndf-image", "own-image"]);
  for (const name of files) expect(built()).toContain(`/assets/${name}`);

  // 取った ai-plugins の本文を使い回し、次は取りに行かない
  rmSync(ndf, { recursive: true });
  await buildFront();
  expect(built()).toContain("# NDF の本文");
});

it("本文は文書ごとの塊に分け、目次の塊には入れない", async () => {
  await buildFront();
  const texts = ["# nd-factory の本文", "# NDF の本文", "ndf--v1.2.3"];
  const held = readdirSync(join(root, OUT, "assets"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => readFileSync(join(root, OUT, "assets", name), "utf8"))
    .map((code) => texts.filter((text) => code.includes(text)))
    .filter((found) => found.length > 0);
  expect(held.sort()).toEqual(texts.map((text) => [text]).sort());
});

it("検索で見る文字を、見出しで区切って本文と同じ塊に入れる。ブラウザーでは解析しない", async () => {
  writeFileSync(join(root, "docs/a.md"), "# 題\n\n前の文\n\n## 準備\n\n**端末**を\n開く\n");
  const { load } = helpPlugin(root, ndf);
  const code = (load as unknown as (id: string) => string)("\0virtual:nd-help/a");
  const { texts } = (await import(`data:text/javascript,${encodeURIComponent(code)}`)) as { texts: unknown };
  expect(texts).toEqual([
    { text: "\n前の文" },
    { slug: "準備", text: "準備\n端末を 開く" },
  ]);
});

// plain.js は virtual:nd-help を読まない。ヘルプのパネルを作る前のフロントと、読み忘れた組み立ても失敗させる
it("ai-plugins を取れなければ失敗し、何も出さない", async () => {
  await expect(buildFront("plain.js", join(dir, "none"))).rejects.toThrow("文書を取れない");
  expect(existsSync(join(root, OUT))).toBe(false);
});

it("目次にある ai-plugins の文書が固定したコミットに無ければ失敗し、何も出さない", async () => {
  const path = join(root, "docs/nd-factory/help");
  for (const file of [`${path}.json`, `${path}-page.json`]) writeFileSync(file, readFileSync(file, "utf8").replace("docs/b.md", "docs/none.md"));
  await expect(buildFront()).rejects.toThrow("文書を取れない");
  expect(existsSync(join(root, OUT))).toBe(false);
});

it("先にまとめて取った文書は、後から 1 本ずつ取りに行かずに読める", () => {
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  const pinned = pinnedRepository(root, { repository: "acme/ndf", commit, tag: "ndf--v1.2.3" }, `file://${ndf}`);
  pinned.prefetch(["docs/b.md"]);
  rmSync(ndf, { recursive: true });
  expect(pinned.read("docs/b.md")).toContain("# NDF の本文");
  // まとめて取る対象に挙げなかったものは、手元に無い
  expect(() => pinned.bytes("docs/images/b.png")).toThrow("文書を取れない");
});

it("文書の一覧を取れた後でも、本文をまとめて取れなければ失敗し、何も出さない", async () => {
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  const url = `file://${ndf}`;
  pinnedRepository(root, { repository: "acme/ndf", commit, tag: "ndf--v1.2.3" }, url);
  rmSync(ndf, { recursive: true });
  await expect(buildFront("main.js", url)).rejects.toThrow(`ヘルプに載せる acme/ndf の文書を取れない（${commit}、git fetch）`);
  expect(existsSync(join(root, OUT))).toBe(false);
});
