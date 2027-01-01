import { compare, major, valid } from "semver";
import { RUNTIME_VERSION_MAX } from "./rows.ts";

// 手元のマシンの nd ランタイムの版（semver）の比べ。行を読み書きしない。
// 読みと比べは npm の使う node-semver に任せる（自前で書かない。MVV Value 15）。
// 前リリースの印のある版は同じ 3 つの整数の正式な版より古く、ビルドメタデータは比べに使わない（SemVer 2.0.0 の 10・11）

// a が b より古ければ負、同じなら 0、新しければ正。どちらかが semver として読めなければ null
export function compareVersions(a: string, b: string): number | null {
  if (valid(a) === null || valid(b) === null) return null;
  return compare(a, b);
}

// 番号の付け方の世代。0.x → 年月日の番号（2026.1228.524）→ Release Manifest の番号（12.21.1-dev.3）の順に替わる
// （docs/nd-factory/release-channels.md の「登録済みの PC を切り替える手順」）
const DATED_SINCE = 2000;
function generationOf(version: string): 0 | 1 | 2 {
  const first = major(version);
  if (first === 0) return 0;
  return first >= DATED_SINCE ? 1 : 2;
}

// 年月日の番号から替えた後の番号か。semver として読めなければ false
export const isReleaseNumber = (version: string): boolean => valid(version) !== null && generationOf(version) === 2;

// version が than より古いか。世代が違えば数の大小でなく世代で比べる。どちらかが semver として読めなければ false
export function isOlder(version: string, than: string): boolean {
  const against = compareVersions(version, than);
  if (against === null) return false;
  const generations = generationOf(version) - generationOf(than);
  return (generations === 0 ? against : generations) < 0;
}

// ヘッダ ND-Runtime-Version の値の形（<主>.<副>.<修正>。前リリースの印とビルドメタデータを持ってよい）。先頭の v や 2 つ組は読まない
const RUNTIME_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export type RuntimeVersionCheck = { readonly ok: true; readonly version: string } | { readonly ok: false; readonly minVersion: string };

// ヘッダの版が最小の版以上なら通す。ヘッダが無い・読めない・下回るとき、マシンの行の runtime_version に書けない長さのときは最小の版を返す。行を読み書きしない
export function checkRuntimeVersion(header: string | undefined, minVersion: string): RuntimeVersionCheck {
  if (header === undefined || header.length > RUNTIME_VERSION_MAX || !RUNTIME_VERSION_PATTERN.test(header)) return { ok: false, minVersion };
  // 最小の版が年月日の番号でも、dev の番号の版を下回ると読まないよう、世代から比べる
  return valid(header) !== null && !isOlder(header, minVersion) ? { ok: true, version: header } : { ok: false, minVersion };
}
