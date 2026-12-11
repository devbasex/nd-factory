import { compare, valid } from "semver";

// 手元のマシンの nd ランタイムの版（semver）の比べ。行を読み書きしない。
// 読みと比べは npm の使う node-semver に任せる（自前で書かない。MVV Value 15。比べた結果は issues/399/design-detail-server.md の「既存部品の確認」）。
// 前リリースの印のある版は同じ 3 つの整数の正式な版より古く、ビルドメタデータは比べに使わない（SemVer 2.0.0 の 10・11）

// a が b より古ければ負、同じなら 0、新しければ正。どちらかが semver として読めなければ null
export function compareVersions(a: string, b: string): number | null {
  if (valid(a) === null || valid(b) === null) return null;
  return compare(a, b);
}
