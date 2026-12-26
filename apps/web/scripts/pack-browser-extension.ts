import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { packExtension } from "./browser-extension-plugin.ts";

// Chrome ウェブストアに出す拡張機能の zip を作る（`npm run extension:pack [-- 置く所]`。docs/operations/browser-extension-store.md）。
// 中身はフロントが配る zip と同じで、名前にはストアで見分けられるようバージョンを入れる
const out = resolve(process.argv[2] ?? join(import.meta.dirname, "../../../dist/store"));
const { version, zip } = await packExtension();
const path = join(out, `nd-factory-chrome-${version}.zip`);
await mkdir(out, { recursive: true });
await writeFile(path, zip);
console.log(path);
