import { type KeySigner, openJws } from "./response-signature.ts";
import { signJws } from "./dpop.ts";

// 配布のマニフェスト（docs/nd-factory/detail/machine-security.md の「配布物の署名」）。nd ランタイムの版と、配布物のファイルの SHA-256 を、
// 配布キーで直に署名したコンパクト JWS。反映のステージが作り、nd ランタイムが入れ替える前に自分で確かめる。
// nd ランタイムでも動くよう node: の組み込みを読まない

// 応答の署名や、応答キーの証明として使えないようにする用途の印
const MANIFEST_TYP = "nd-runtime-manifest+jwt";

export type RuntimeManifest = { readonly version: string; readonly sha256: string };

const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function signRuntimeManifest(signer: KeySigner, manifest: RuntimeManifest): Promise<string> {
  return signJws(MANIFEST_TYP, signer.jwk, { version: manifest.version, sha256: manifest.sha256 }, signer.sign);
}

/** distributionKey（固定した配布キーのフィンガープリント）が署名したマニフェストの中身。合わなければ null */
export async function verifyRuntimeManifest(manifest: string, distributionKey: string): Promise<RuntimeManifest | null> {
  try {
    const { signer, claims } = await openJws(manifest, MANIFEST_TYP);
    const { version, sha256 } = claims;
    if (signer !== distributionKey || typeof version !== "string" || !VERSION.test(version) || typeof sha256 !== "string" || !SHA256.test(sha256)) return null;
    return { version, sha256 };
  } catch {
    return null;
  }
}
