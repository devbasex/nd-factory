import { type KeySigner, openJws } from "./response-signature.ts";
import { signJws } from "./dpop.ts";

// 配布のマニフェスト（docs/nd-factory/detail/machine-security.md の「配布物の署名」）。nd ランタイムの版と、配布物のファイルの SHA-256 と、コンテナの部分の同じ値を、
// 配布キーで直に署名したコンパクト JWS。反映のステージが作り、nd ランタイムが入れ替える前に自分で確かめる。
// nd ランタイムでも動くよう node: の組み込みを読まない

// 応答の署名や、応答キーの証明として使えないようにする用途の印
const MANIFEST_TYP = "nd-runtime-manifest+jwt";

/** コンテナの部分（nd-runtime-container.mjs）の版と SHA-256 と、要る取り決めの版 */
export type RuntimeContainerManifest = { readonly version: string; readonly sha256: string; readonly protocol: number };
export type RuntimeManifest = { readonly version: string; readonly sha256: string; readonly container?: RuntimeContainerManifest };

const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function signRuntimeManifest(signer: KeySigner, manifest: RuntimeManifest): Promise<string> {
  return signJws(MANIFEST_TYP, signer.jwk, { version: manifest.version, sha256: manifest.sha256, ...(manifest.container === undefined ? {} : { container: { ...manifest.container } }) }, signer.sign);
}

const isRelease = (version: unknown, sha256: unknown): boolean => typeof version === "string" && VERSION.test(version) && typeof sha256 === "string" && SHA256.test(sha256);

function containerOf(claim: unknown): RuntimeContainerManifest | null {
  if (typeof claim !== "object" || claim === null) return null;
  const { version, sha256, protocol } = claim as Partial<RuntimeContainerManifest>;
  return isRelease(version, sha256) && Number.isInteger(protocol) ? { version: version!, sha256: sha256!, protocol: protocol! } : null;
}

/** distributionKey（固定した配布キーのフィンガープリント）が署名したマニフェストの中身。合わなければ null */
export async function verifyRuntimeManifest(manifest: string, distributionKey: string): Promise<RuntimeManifest | null> {
  try {
    const { signer, claims } = await openJws(manifest, MANIFEST_TYP);
    const { version, sha256 } = claims;
    if (signer !== distributionKey || !isRelease(version, sha256)) return null;
    // 読めないコンテナの部分は無いものとして扱い、本体の更新は止めない（この後の版が形を変えても、本体を先に更新できる）
    const container = containerOf(claims["container"]);
    return { version: version as string, sha256: sha256 as string, ...(container === null ? {} : { container }) };
  } catch {
    return null;
  }
}
