import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { releaseDataForms } from "@nd-factory/contracts/data-form";
import { BROWSER_EXTENSION_VERSION_KEY } from "@nd-factory/contracts/release-files";
import { type ReleaseDraft, releaseDraftSchema } from "@nd-factory/contracts/release-manifest";
import { ndfPin, readNdfRecordFormat } from "./ndf-record-format.ts";

// Release Manifest のうち、合成のときに決まる分（docs/nd-factory/release-channels.md の「Release Manifest」）。
// 反映のステージはリポジトリのファイルを受けないので、アプリのスタックがテンプレートに書いて渡す

/** 版の文字列だけが違うファイルを同じ中身と見分けるための要約値 */
export const contentDigest = (text: string, version: string): string => createHash("sha256").update(text.replaceAll(version, "")).digest("hex");

export type RuntimeParts = Pick<ReleaseDraft["components"], "runtime" | "runtime_container">;

function extensionVersion(webDistPath: string): string {
  const path = join(webDistPath, BROWSER_EXTENSION_VERSION_KEY);
  try {
    return (JSON.parse(readFileSync(path, "utf8")) as { version: string }).version;
  } catch {
    throw new Error(`Chrome の拡張機能のバージョンが無い: ${path}（npm run build:web を打ってからやり直す）`);
  }
}

/** sessionImage は、反映のパイプラインが置いたイメージの名前（`<置き場>:<タグ>@sha256:<64 桁>`）。置き場の名前は載せず、ダイジェストだけを載せる */
export function releaseDraft(parts: RuntimeParts, { webDistPath, ndRuntimeBundlePath }: { webDistPath: string; ndRuntimeBundlePath: string }, sessionImage: string | undefined): ReleaseDraft {
  const pin = ndfPin();
  return releaseDraftSchema.parse({
    components: {
      ...parts,
      ...(sessionImage ? { session_image: { digest: sessionImage.split("@")[1] } } : {}),
      ndf: { version: pin.ndf_tag.replace("ndf--v", ""), tag: pin.ndf_tag, commit: pin.ndf_ref },
      browser_extension: { version: extensionVersion(webDistPath) },
    },
    // 一緒に動かしてよい組と nd ランタイムの下限は、それを決める仕組み（作りの順 8）が入るまで、初めの値にする
    accepts: { front: [], runtime: [] },
    data: releaseDataForms(readNdfRecordFormat(ndRuntimeBundlePath)),
    floors: { runtime: 1 },
  });
}
