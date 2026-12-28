import type { SourceHistory } from "@nd-factory/contracts/git-version";
import { BROWSER_EXTENSION_VERSION_KEY } from "@nd-factory/contracts/release-files";
import { zipSync } from "fflate";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { build, type Plugin } from "vite";

// 手元の Chrome の拡張機能（apps/browser-extension）を束ねて zip にし、フロントの配布物 downloads/ に置く。
// URL とバージョンは virtual:nd-browser-extension としてフロントに渡す（docs/nd-factory/detail/browser-extension.md の「バージョンと配布物」）。
// 名前に中身の要約値を入れるので、配信のキャッシュの消去が要らない

const ID = "virtual:nd-browser-extension";
// apps/* どうしは import しないので、パスで渡す
const EXTENSION = resolve(import.meta.dirname, "../../browser-extension");

/** `history` は、この版のもとの履歴を Git から引く。使うのはストアへの提出だけなので、呼ばれるまで引かない */
export type Package = { url: string; version: string; zip: Uint8Array; history: () => SourceHistory };

export async function packExtension(): Promise<Package> {
  const dir = await mkdtemp(join(tmpdir(), "nd-extension-package-"));
  let history: Package["history"] | undefined;
  // バージョンを決めるプラグイン（apps/browser-extension/scripts/version-plugin.ts）が渡す関数を受け取る
  const receiver: Plugin = {
    name: "nd-extension-history",
    configResolved({ plugins }) {
      history = (plugins.find(({ name }) => name === "nd-extension-version")?.api as Pick<Package, "history"> | undefined)?.history;
    },
  };
  try {
    await build({ root: EXTENSION, configFile: join(EXTENSION, "vite.config.ts"), logLevel: "warn", plugins: [receiver], build: { outDir: dir, emptyOutDir: true } });
    if (history === undefined) throw new Error("拡張機能のバージョンを決めるプラグイン（nd-extension-version）が無い");
    const entries = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    const paths = entries.map((entry) => join(entry.parentPath, entry.name)).sort();
    const files = Object.fromEntries(await Promise.all(paths.map(async (path) => [relative(dir, path), await readFile(path)] as const)));
    // 同じ中身からいつも同じ zip を作るよう、時刻を固定する（zip が持てる初めの日）
    const zip = zipSync(files, { level: 9, mtime: new Date(1980, 0, 1) });
    const { version } = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as { version: string };
    return { url: `/downloads/nd-browser-extension-${createHash("sha256").update(zip).digest("hex").slice(0, 12)}.zip`, version, zip, history };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function browserExtensionPlugin(): Plugin {
  let packed: Promise<Package> | undefined;
  const pack = () => (packed ??= packExtension());
  let serving = false;
  return {
    name: "nd-browser-extension",
    // 開発のサーバーでは、ファイルに書かずに返す
    configureServer(server) {
      serving = true;
      server.middlewares.use("/downloads/", (_req, res, next) => {
        pack().then(({ zip }) => {
          res.setHeader("content-type", "application/zip");
          res.end(zip);
        }, next);
      });
    },
    resolveId: (id) => (id === ID ? `\0${ID}` : null),
    async load(id) {
      if (id !== `\0${ID}`) return null;
      const { url, version, zip } = await pack();
      if (!serving) {
        this.emitFile({ type: "asset", fileName: url.slice(1), source: zip });
        // 合成が、配っている版として Release Manifest に載せる（infra/lib/release-draft.ts）
        this.emitFile({ type: "asset", fileName: BROWSER_EXTENSION_VERSION_KEY, source: JSON.stringify({ version }) });
      }
      return `export const url = ${JSON.stringify(url)};\nexport const version = ${JSON.stringify(version)};`;
    },
  };
}
