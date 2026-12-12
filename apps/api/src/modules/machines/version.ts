import { compare, valid } from "semver";
import { RUNTIME_VERSION_MAX } from "./rows.ts";

// 手元のマシンの nd ランタイムの版（semver）の比べ。行を読み書きしない。
// 読みと比べは npm の使う node-semver に任せる（自前で書かない。MVV Value 15。比べた結果は issues/399/design-detail-server.md の「既存部品の確認」）。
// 前リリースの印のある版は同じ 3 つの整数の正式な版より古く、ビルドメタデータは比べに使わない（SemVer 2.0.0 の 10・11）

// a が b より古ければ負、同じなら 0、新しければ正。どちらかが semver として読めなければ null
export function compareVersions(a: string, b: string): number | null {
  if (valid(a) === null || valid(b) === null) return null;
  return compare(a, b);
}

// ヘッダ ND-Runtime-Version の値の形（<主>.<副>.<修正>。前リリースの印とビルドメタデータを持ってよい）。先頭の v や 2 つ組は読まない
const RUNTIME_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export type RuntimeVersionCheck = { readonly ok: true; readonly version: string } | { readonly ok: false; readonly minVersion: string };

// ヘッダの版が最小の版以上なら通す。ヘッダが無い・読めない・下回るとき、マシンの行の runtime_version に書けない長さのときは最小の版を返す。行を読み書きしない
export function checkRuntimeVersion(header: string | undefined, minVersion: string): RuntimeVersionCheck {
  if (header === undefined || header.length > RUNTIME_VERSION_MAX || !RUNTIME_VERSION_PATTERN.test(header)) return { ok: false, minVersion };
  const against = compareVersions(header, minVersion);
  return against !== null && against >= 0 ? { ok: true, version: header } : { ok: false, minVersion };
}
