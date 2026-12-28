import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// NDF の記録の形の番号（docs/nd-factory/release-channels.md の「替えられるかの決め方」）。組み立てのとき（npm run build:web）に、
// 固定の点の NDF の配布物から 1 つのファイルだけを取り、束ねた nd ランタイムの隣に置く。合成（release-draft.ts）が Release Manifest の data に取り込む

const NDF_REPOSITORY = "https://github.com/devbasex/ai-plugins";
const RECORD_FORMAT = "plugins/ndf/contracts/record-format.json";
const FILE = "ndf-record-format.json";

export type NdfPin = { ndf_ref: string; ndf_tag: string };
export const ndfPin = (): NdfPin => JSON.parse(readFileSync(new URL("../../ndf-pin.json", import.meta.url), "utf8")) as NdfPin;

const besideBundle = (bundlePath: string): string => join(dirname(bundlePath), FILE);

export function takeNdfRecordFormat(bundlePath: string, commit: string = ndfPin().ndf_ref, repository: string = NDF_REPOSITORY): void {
  const work = mkdtempSync(join(tmpdir(), "nd-ndf-record-format-"));
  try {
    const git = (...args: string[]): string => execFileSync("git", ["-C", work, ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    git("init", "-q");
    git("remote", "add", "origin", repository);
    // ファイルの中身は、読むものだけを取る
    git("fetch", "-q", "--depth", "1", "--no-tags", "--filter=blob:none", "origin", commit);
    writeFileSync(besideBundle(bundlePath), git("show", `${commit}:${RECORD_FORMAT}`));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function readNdfRecordFormat(bundlePath: string): unknown {
  const path = besideBundle(bundlePath);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`NDF の記録の形の番号が無い: ${path}（npm run build:web を打ってからやり直す）`);
  }
  return JSON.parse(text);
}
