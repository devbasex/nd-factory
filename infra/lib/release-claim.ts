import { fileURLToPath } from "node:url";
import { serviceVersion } from "@nd-factory/contracts/git-version";
import { releaseClaimKey } from "@nd-factory/contracts/release-files";
import { type ReleaseClaim, releaseClaimSchema } from "@nd-factory/contracts/release-manifest";
import semver from "semver";
import { awsCli, required } from "./deploy-guard.ts";
import { ndfPin } from "./ndf-record-format.ts";
import { stackState } from "./response-key-chain.ts";
import { type ReleaseStore, releaseStore } from "./release-store.ts";

// 反映の準備の段が、束ねる前に打つ。Release Manifest の通し番号と dev の番号を 1 回の書き込みで取り、`<通し番号>,<番号>` を標準出力へ出す
// （docs/nd-factory/release-channels.md の「採番」と「通し番号」）。取れなければ失敗で終わり、準備の手順が年月日の番号のまま反映を続ける。
// 取った後に反映が失敗した番号は、欠番になる。
// DEV_NUMBER_OPTION を付けないのは、パイプラインのスタックを反映する前の準備の手順である。合成の後に打ち、配布物はもう年月日の番号なので、
// 年月日の番号で通し番号だけを取り、通し番号だけを出す

export const RELEASE_CLAIM_ENV = "ND_RELEASE_CLAIM";
export type ReleaseClaimTarget = { region: string; account: string; appStack: string; lookupRole: string };

export const DEV_NUMBER_OPTION = "--dev-number";

// 並んだ反映と続けてぶつかっても足りる数
const MAX_ATTEMPTS = 20;

const isDevNumber = (number: string): boolean => semver.prerelease(number)?.[0] === "dev";

/**
 * 次の dev の番号。taken は、最後に取られた dev の番号と、その後に取られた番号。
 * dev の番号がまだ無ければ、NDF の番号から始める。予定していた番号を stable が先に使ったら、その次へ進む
 */
export function nextDevNumber(taken: readonly string[], ndf: string): string {
  const last = taken.find(isDevNumber);
  const next = last === undefined ? `${ndf}-dev.1` : semver.inc(last, "prerelease")!;
  // 年月日の番号は `-` を持つので、stable に数えない
  const stable = semver.rsort(taken.filter((number) => /^\d+\.\d+\.\d+$/.test(number)))[0];
  return stable !== undefined && semver.gt(stable, next) ? `${semver.inc(stable, "patch")}-dev.1` : next;
}

/** 最後に取られた dev の番号までを、新しい順に読む。dev の番号がまだ無い初めの 1 回だけは、すべてを読む */
async function takenSinceDev(store: ReleaseStore, last: number): Promise<string[]> {
  const taken: string[] = [];
  for (let sequence = last; sequence > 0; sequence -= 1) {
    const { number } = releaseClaimSchema.parse(JSON.parse(await store.read(releaseClaimKey(sequence))));
    taken.push(number);
    if (isDevNumber(number)) break;
  }
  return taken;
}

/** ndf は、初めの dev の番号にする NDF の番号 */
export const devNumberOf = (store: ReleaseStore, ndf: string) => async (last: number): Promise<string> => nextDevNumber(await takenSinceDev(store, last), ndf);

/** numberOf は、最後の通し番号から、見せる番号を決める。先に取られたら、通し番号と一緒に決め直す */
export async function claimRelease(store: ReleaseStore, numberOf: (last: number) => Promise<string>, claim: Omit<ReleaseClaim, "number">): Promise<{ sequence: number; number: string }> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const last = await store.lastSequence();
    const number = await numberOf(last);
    const sequence = last + 1;
    if (await store.create(releaseClaimKey(sequence), JSON.stringify(releaseClaimSchema.parse({ number, ...claim })), "application/json")) return { sequence, number };
  }
  throw new Error(`${MAX_ATTEMPTS} 回試しても、ほかの反映に先に取られた`);
}

if (import.meta.main) {
  try {
    const { region, account, appStack, lookupRole } = JSON.parse(required(process.env, RELEASE_CLAIM_ENV)) as ReleaseClaimTarget;
    const { webBucket: bucket } = await stackState({ region, appStack }, lookupRole, "lookup のロール", awsCli);
    if (!bucket) throw new Error("アプリのスタックに置き場の出力がまだ無い。次の反映から番号を取る");
    const store = releaseStore({ bucket, account, region }, awsCli);
    const dev = process.argv[2] === DEV_NUMBER_OPTION;
    const numberOf = dev ? devNumberOf(store, ndfPin().ndf_tag.replace("ndf--v", "")) : async () => serviceVersion(fileURLToPath(new URL("../../", import.meta.url))).split("+")[0]!;
    const { sequence, number } = await claimRelease(store, numberOf, { commit: required(process.env, "CODEBUILD_RESOLVED_SOURCE_VERSION"), created_at: new Date().toISOString() });
    console.error(`Release Manifest: 通し番号 ${sequence} を取った（${number}）`);
    process.stdout.write(dev ? `${sequence},${number}` : String(sequence));
  } catch (e) {
    console.error(`警告: Release Manifest の番号を取れない（${e instanceof Error ? e.message : String(e)}）`);
    process.exitCode = 1;
  }
}
