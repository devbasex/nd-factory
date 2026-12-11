// 手元のマシンの nd ランタイムの版（semver）の読みと比べ。行を読み書きしない。
// 依存を足さずに、MAJOR.MINOR.PATCH の 3 つの整数と前リリースの印で比べる（前リリースの印のある版は、同じ 3 つの整数の正式な版より古い）

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

type ParsedVersion = { readonly core: readonly [number, number, number]; readonly pre: readonly string[] | null };

function parseVersion(version: string): ParsedVersion | null {
  const m = SEMVER.exec(version);
  if (m === null) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? null : m[4].split(".") };
}

const NUMERIC = /^\d+$/;

// 前リリースの印どうしの比べ。数字だけの部分は数として比べ、数字だけの部分は文字を含む部分より小さく、前の部分が同じなら短い方が小さい
function comparePre(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const x = a[i] ?? "";
    const y = b[i] ?? "";
    if (x === y) continue;
    const xn = NUMERIC.test(x);
    const yn = NUMERIC.test(y);
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

// a が b より古ければ負、同じなら 0、新しければ正。どちらかが semver として読めなければ null
export function compareVersions(a: string, b: string): number | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (x === null || y === null) return null;
  for (let i = 0; i < 3; i += 1) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
  return comparePre(x.pre, y.pre);
}
