import { fileURLToPath } from "node:url";
import { serviceVersion } from "@nd-factory/contracts/git-version";
import { releaseClaimKey } from "@nd-factory/contracts/release-files";
import { type ReleaseClaim, releaseClaimSchema } from "@nd-factory/contracts/release-manifest";
import { awsCli, required } from "./deploy-guard.ts";
import { stackState } from "./response-key-chain.ts";
import { type ReleaseStore, releaseStore } from "./release-store.ts";

// 反映の準備の段が、合成の後に打つ。Release Manifest の通し番号を取り、標準出力へ出す（docs/nd-factory/release-channels.md の「通し番号」）。
// 取れなければ失敗で終わり、準備の手順が番号の無いまま反映を続ける。取った後に反映が失敗した番号は、欠番になる

export const RELEASE_CLAIM_ENV = "ND_RELEASE_CLAIM";
export type ReleaseClaimTarget = { region: string; account: string; appStack: string; lookupRole: string };

// 並んだ反映と続けてぶつかっても足りる数
const MAX_ATTEMPTS = 20;

export async function claimSequence(store: ReleaseStore, claim: ReleaseClaim): Promise<number> {
  const body = JSON.stringify(releaseClaimSchema.parse(claim));
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const sequence = (await store.lastSequence()) + 1;
    if (await store.create(releaseClaimKey(sequence), body, "application/json")) return sequence;
  }
  throw new Error(`${MAX_ATTEMPTS} 回試しても、ほかの反映に先に取られた`);
}

if (import.meta.main) {
  try {
    const { region, account, appStack, lookupRole } = JSON.parse(required(process.env, RELEASE_CLAIM_ENV)) as ReleaseClaimTarget;
    const { webBucket: bucket } = await stackState({ region, appStack }, lookupRole, "lookup のロール", awsCli);
    if (!bucket) throw new Error("アプリのスタックに置き場の出力がまだ無い。次の反映から番号を取る");
    const [number = ""] = serviceVersion(fileURLToPath(new URL("../../", import.meta.url))).split("+");
    const claim = { number, commit: required(process.env, "CODEBUILD_RESOLVED_SOURCE_VERSION"), created_at: new Date().toISOString() };
    const sequence = await claimSequence(releaseStore({ bucket, account, region }, awsCli), claim);
    console.error(`Release Manifest: 通し番号 ${sequence} を取った（${number}）`);
    process.stdout.write(String(sequence));
  } catch (e) {
    console.error(`警告: Release Manifest の通し番号を取れない（${e instanceof Error ? e.message : String(e)}）`);
    process.exitCode = 1;
  }
}
