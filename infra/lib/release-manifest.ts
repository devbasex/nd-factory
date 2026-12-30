import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { releaseClaimKey, releaseManifestKey } from "@nd-factory/contracts/release-files";
import type { ReleaseClaim, ReleaseDraft, ReleaseManifest } from "@nd-factory/contracts/release-manifest";
import type { GuardConfig } from "./assembly-check.ts";
import { awsCli, guardConfigFrom, required } from "./deploy-guard.ts";
import { releaseStore } from "./release-store.ts";
import { CHANNEL_PARAMETER, CHANNEL_RUNTIME_PARAMETER, deployedState, distributionSigner, publicKey, type Signer } from "./response-key-chain.ts";
import { checkProtectedBranch, type ReleaseIo } from "./runtime-release.ts";

// 反映のステージが、nd ランタイムの配布物の署名の後、cdk deploy の前に打つ（docs/nd-factory/release-channels.md の「Release Manifest」）。
// 準備が取った通し番号の Release Manifest を作り、配布キーで署名して置き場に置き、dev のチャンネルの指し先（<通し番号>,<nd ランタイムの版>）を標準出力へ出す。
// 指し先はアプリのスタックのパラメーターなので、反映に失敗すれば CloudFormation が前の値へ戻し、その番号は欠番になる。
// 作れないか署名できなければ、今の指し先を返して反映だけを続ける

// テンプレートの Metadata のうち、Release Manifest の、合成のときに決まる分を持つキー（app-stack.ts が書く）
export const RELEASE_DRAFT_METADATA = "ReleaseDraft";
// 準備が取った通し番号を受ける環境変数。取れなかったときは 0
export const RELEASE_SEQUENCE_ENV = "RELEASE_SEQUENCE";

/** dev のチャンネルの指し先。sequence は通し番号、runtime はその nd ランタイムの版。空の文字列は、パラメーターを渡さない */
export type ReleasePointer = { sequence: string; runtime: string };

export type ReleaseManifestParts = {
  signReleaseManifest: (signer: Signer, manifest: ReleaseManifest) => Promise<string>;
  openReleaseManifest: (jws: string, distributionKeys: readonly string[]) => Promise<Record<string, unknown> | null>;
  fingerprintOf: (jwk: Signer["jwk"]) => Promise<string>;
  derToRaw: (der: Uint8Array) => Uint8Array;
};

/** 中身の要約値が前と同じ部品は、前の版と SHA-256 のまま引き継ぐ。PC に要らない更新を出さないためである */
function inherit(built: ReleaseDraft["components"], previous: ReleaseManifest | null): ReleaseDraft["components"] {
  const { runtime, runtime_container: container } = previous?.components ?? {};
  return {
    ...built,
    ...(runtime?.content === built.runtime.content ? { runtime } : {}),
    ...(container?.content === built.runtime_container.content ? { runtime_container: container } : {}),
  };
}

export async function releaseManifest(config: GuardConfig, template: unknown, claimed: string, parts: ReleaseManifestParts, io: ReleaseIo): Promise<ReleasePointer> {
  const { Parameters: parameters, Metadata: metadata } = template as { Parameters?: Record<string, unknown>; Metadata?: Record<string, unknown> };
  const draft = metadata?.[RELEASE_DRAFT_METADATA] as ReleaseDraft | undefined;
  // この仕組みを知らない版へ戻す反映。テンプレートに無いパラメーターを渡すと CloudFormation が拒む
  if (parameters?.[CHANNEL_PARAMETER] === undefined || draft === undefined) {
    io.log("Release Manifest: テンプレートが指し先を受けないので、作らない");
    return { sequence: "", runtime: "" };
  }
  // 読めなければ投げて反映を止める。今の指し先が分からないまま反映すると、指し先が消える
  const { channel: current, channelRuntime, webBucket: bucket, distributionKey, previousDistributionKey } = await deployedState(config, io.aws);
  // 通し番号だけを受けるテンプレートへ、版を渡さない
  const pointer = (sequence: string, runtime: string): ReleasePointer => ({ sequence, runtime: parameters[CHANNEL_RUNTIME_PARAMETER] === undefined ? "" : runtime });
  try {
    const sequence = Number(claimed);
    if (!(sequence > 0)) throw new Error("準備が通し番号を取れていない");
    if (sequence <= Number(current)) throw new Error(`通し番号 ${sequence} が、今の指し先 ${current} より新しくない`);
    if (!bucket || !distributionKey) throw new Error("置き場か配布キーがまだ無い。次の反映から作る");
    await checkProtectedBranch(config, io);
    const store = releaseStore({ bucket, account: config.account, region: config.region }, io.aws);
    const keyOf = async (arn: string) => await parts.fingerprintOf(await publicKey(config, arn, io.aws));
    const key = await keyOf(distributionKey);

    // 置き場を書き換えられても、別の SHA-256 に署名しないよう、配布キーの署名が合うものだけを引き継ぐ
    const keys = [key, ...(previousDistributionKey ? [await keyOf(previousDistributionKey)] : [])];
    const previous = current === "" ? null : ((await parts.openReleaseManifest(await store.read(releaseManifestKey(Number(current))), keys)) as ReleaseManifest | null);
    if (current !== "" && previous === null) io.log(`警告: 前の Release Manifest（通し番号 ${current}）の署名が合わないので、部品の版を引き継がない`);

    const { number, commit, created_at } = JSON.parse(await store.read(releaseClaimKey(sequence))) as ReleaseClaim;
    const manifest: ReleaseManifest = {
      format: 1,
      number,
      channel: "dev",
      sequence,
      created_at,
      components: { service: { commit }, ...inherit(draft.components, previous) },
      accepts: draft.accepts,
      data: draft.data,
      // stable のチャンネルはまだ無い
      floors: { stable: 0, runtime: draft.floors.runtime },
    };
    const signed = await distributionSigner(config, distributionKey, parts.derToRaw, io.aws, (signer) => parts.signReleaseManifest(signer, manifest));
    if (!(await store.create(releaseManifestKey(sequence), signed, "application/jose"))) {
      // 失敗した反映のステージのやり直し。前の回が置いたものと中身が同じなら、それを使う
      const placed = await parts.openReleaseManifest(await store.read(releaseManifestKey(sequence)), [key]);
      if (JSON.stringify(placed) !== JSON.stringify(manifest)) throw new Error(`通し番号 ${sequence} に、中身の違うものがもうある`);
    }
    io.log(`Release Manifest: 通し番号 ${sequence}（${number}）に署名して置いた`);
    return pointer(String(sequence), manifest.components.runtime.version);
  } catch (e) {
    io.log(`警告: Release Manifest を作らない（${e instanceof Error ? e.message : String(e)}）。指し先を${current === "" ? "空" : ` ${current} `}のまま、反映を続ける`);
    return pointer(current, channelRuntime);
  }
}

/**
 * 標準出力は指し先だけにし、経過は標準エラー出力へ出す
 * @public pipeline-stack.ts の束ねる起点（文字列）が呼ぶので、使わない export とみなされる
 */
export async function mainManifest(parts: ReleaseManifestParts): Promise<void> {
  try {
    const dir = process.argv[2];
    if (!dir) throw new Error("合成の結果の置き場の指定が無い");
    const config = guardConfigFrom(required(process.env, "ND_GUARD_CONFIG"));
    const template: unknown = JSON.parse(await readFile(join(dir, `${config.appStack}.template.json`), "utf8"));
    const io = { aws: awsCli, fetch, sleep: delay, log: (line: string) => console.error(line) };
    const { sequence, runtime } = await releaseManifest(config, template, process.env[RELEASE_SEQUENCE_ENV] ?? "", parts, io);
    process.stdout.write(`${sequence},${runtime}`);
  } catch (e) {
    console.error(`反映しない: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
