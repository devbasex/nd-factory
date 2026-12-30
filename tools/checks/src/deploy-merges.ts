// 手元の Git の履歴から、反映に入るマージと、それぞれが反映の要るものかを読む

import { matchesGlob } from "node:path";
import { DEPLOY_PATHS, NO_DEPLOY_PATHS } from "@nd-factory/contracts/deploy-batching";
import type { CommandRun } from "./deploy-pipeline.ts";

/** 反映の要るファイルなら true、要らないファイルなら false。どちらにも分けていない置き場なら undefined */
export function deployNeeded(path: string): boolean | undefined {
  // matchesGlob の * と ** は点で始まる名前に当たらないので、パスと glob の点を同じ別の文字に替えて照らす
  const plain = (text: string) => text.replaceAll(".", "_");
  const matches = (globs: readonly string[]) => globs.some((glob) => matchesGlob(plain(path), plain(glob)));
  return matches(DEPLOY_PATHS) ? true : matches(NO_DEPLOY_PATHS) ? false : undefined;
}

/** `at` はマージした時刻（ミリ秒）。`title` は `#番号 題` で、Pull Request のマージでなければ短いコミットの番号と題 */
export type Merge = { title: string; at: number; needed: boolean };

/** `after` の次から `until` までのマージ（新しい順）。どちらかのコミットが手元に無ければ undefined */
export function mergesBetween(git: CommandRun, after: string, until: string): Merge[] | undefined {
  // 移したファイルは、前の場所と後の場所の両方で数える
  const { status, stdout } = git(["-c", "core.quotePath=false", "log", "--first-parent", "-m", "--name-only", "--no-renames", "--format=%x1e%h%x1f%ct%x1f%s%x1f%b%x1f", `${after}..${until}`, "--"]);
  if (status !== 0) return undefined;
  return stdout
    .split("\x1e")
    .slice(1)
    .map((record) => {
      const [hash = "", seconds = "", subject = "", body = "", files = ""] = record.split("\x1f");
      const number = /^Merge pull request #(\d+) /.exec(subject)?.[1];
      const paths = files.split("\n").filter((path) => path !== "");
      return {
        title: number === undefined ? `${hash} ${subject}` : `#${number} ${body.split("\n")[0] ?? ""}`.trim(),
        at: Number(seconds) * 1000,
        // 分けていない置き場は、迷うものとして要る側に数える
        needed: paths.some((path) => deployNeeded(path) !== false),
      };
    });
}
