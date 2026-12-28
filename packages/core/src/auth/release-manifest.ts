import type { ReleaseManifest } from "@nd-factory/contracts/release-manifest";
import { signJws } from "./dpop.ts";
import { type KeySigner, openJws } from "./response-signature.ts";

// Release Manifest の署名（docs/nd-factory/release-channels.md の「Release Manifest」）。配布キーで直に署名したコンパクト JWS で、反映のステージが作る。
// 反映の手順に埋め込む検査にも束ねるので、形の検査（zod）は読む側が releaseManifestSchema で行う

// 応答の署名・応答キーの証明・nd ランタイムだけのマニフェストとして使えないようにする用途の印
const RELEASE_TYP = "nd-release-manifest+jwt";

export function signReleaseManifest(signer: KeySigner, manifest: ReleaseManifest): Promise<string> {
  return signJws(RELEASE_TYP, signer.jwk, manifest, signer.sign);
}

/** distributionKeys（配布キーのフィンガープリント）のどれかが署名した中身。合わなければ null */
export async function openReleaseManifest(jws: string, distributionKeys: readonly string[]): Promise<Record<string, unknown> | null> {
  try {
    const { signer, claims } = await openJws(jws, RELEASE_TYP);
    return distributionKeys.includes(signer) ? claims : null;
  } catch {
    return null;
  }
}
