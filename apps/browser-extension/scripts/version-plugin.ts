import { commitVersions, type SourceHistory } from "@nd-factory/contracts/git-version";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Plugin } from "vite";

// 拡張機能のバージョンを、書き出したマニフェストに入れる（docs/nd-factory/detail/browser-extension.md の「バージョンと配布物」）。
// 形は `2026.1225.952.41234`。初めの 3 つは、束ねる元が最後に変わったコミットの時刻で、新しさを比べる。
// 4 つ目は書き出した中身の要約で、中身が同じかを見る。public/manifest.json の値は、束ねる前の仮のもの

const REPO = join(import.meta.dirname, "../../..");
const PACKAGE = "apps/browser-extension";
/** 束ねたモジュールの一覧に出ないが、中身を決めるもの */
const ALWAYS = [`${PACKAGE}/public`, `${PACKAGE}/vite.config.ts`];
const BUNDLERS = ["vite", "rolldown"];

/** `node_modules/zod/v4/core/api.js` などのパッケージの名前。リポジトリのファイルなら undefined */
const packageOf = (path: string): string | undefined => /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1];

/** `modules`（束ねたモジュールの、リポジトリの根からのパス）・依存・束ねる道具のどれかが変わったコミット */
function sourceHistory(repo: string, modules: readonly string[]): SourceHistory {
  const paths = [...ALWAYS, ...modules.filter((path) => packageOf(path) === undefined)];
  const packages = new Set([...BUNDLERS, ...modules.flatMap((path) => packageOf(path) ?? [])]);
  // 依存が変わると、lock の取得元の行（`https://registry.npmjs.org/zod/-/zod-4.6.7.tgz`）が変わる
  const lockPattern = `/(${[...packages].join("|")})/-/`;
  return { commits: [...commitVersions(repo, paths), ...commitVersions(repo, ["package-lock.json"], "HEAD", lockPattern)], paths, lockPattern };
}

/** `modules` か、依存と束ねる道具が、最後に変わったコミットのバージョン */
export function sourceVersion(repo: string, modules: readonly string[]): string {
  const newest = sourceHistory(repo, modules)
    .commits.map(({ version }) => version)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .at(-1);
  if (newest === undefined) throw new Error("拡張機能のコミットが無いので、バージョンを決められない");
  return newest;
}

/** 書き出したファイルの名前と中身の要約。Chrome のバージョンの 1 つの数（65535 まで）に収める */
async function contentNumber(dir: string): Promise<number> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const hash = createHash("sha256");
  for (const path of paths.sort()) {
    const content = await readFile(path);
    hash.update(`${relative(dir, path)}\0${content.length}\0`).update(content);
  }
  return hash.digest().readUInt16BE(0);
}

/** `api.history` は、束ね終わった後に、もとの履歴を返す。apps/web/scripts/browser-extension-plugin.ts が名前で引いて使う */
export function versionPlugin(): Plugin<{ history: () => SourceHistory }> {
  let modules: string[] = [];
  return {
    name: "nd-extension-version",
    apply: "build",
    api: { history: () => sourceHistory(REPO, modules) },
    buildEnd() {
      // 束ねる道具が作る仮のモジュール（\0 で始まる）と、付いた印（?…）は、ファイルではない
      const files = [...this.getModuleIds()].filter((id) => !id.startsWith("\0")).map((id) => relative(REPO, id.replace(/\?.*$/, "")));
      modules = [...new Set(files)].filter((path) => !path.startsWith(".."));
    },
    async writeBundle({ dir }) {
      const path = join(dir!, "manifest.json");
      const version = `${sourceVersion(REPO, modules)}.${await contentNumber(dir!)}`;
      const manifest = JSON.parse(await readFile(path, "utf8")) as object;
      await writeFile(path, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
    },
  };
}
