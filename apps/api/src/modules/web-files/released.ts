import type { ReleaseManifest } from "@nd-factory/contracts/release-manifest";
import { runtimeContainerFileName, runtimeFileName } from "@nd-factory/contracts/runtime-channel";

// 署名したマニフェストが指す、nd ランタイムの配布物のファイル。フロントの置き場でのキーにする。
// 名前を決めるためだけに中身を読み、署名は確かめない。入れてよいかは、nd ランタイムが配布キーで確かめる

type Sha256 = { readonly sha256: string };

function claimsOf(jws: string): unknown {
  return JSON.parse(Buffer.from(jws.split(".")[1] ?? "", "base64url").toString("utf8"));
}

function fileOf(name: (sha256: string) => string, part: Sha256 | undefined): string {
  if (!/^[0-9a-f]{64}$/.test(part?.sha256 ?? "")) throw new Error("マニフェストに配布物の SHA-256 が無い");
  return `downloads/${name(part!.sha256)}`;
}

/** 年月日の版の配布のマニフェスト（ND_RUNTIME_RELEASE）が指すファイル。本体が先。読めなければ投げる */
export function runtimeReleaseFiles(manifest: string): readonly [string, ...string[]] {
  const claims = claimsOf(manifest) as Sha256 & { readonly container?: Sha256 };
  return [fileOf(runtimeFileName, claims), ...(claims.container === undefined ? [] : [fileOf(runtimeContainerFileName, claims.container)])];
}

/** Release Manifest が指すファイル。読めなければ投げる */
export function releaseManifestFiles(jws: string): readonly string[] {
  const { components } = claimsOf(jws) as Partial<ReleaseManifest>;
  return [fileOf(runtimeFileName, components?.runtime), fileOf(runtimeContainerFileName, components?.runtime_container)];
}
