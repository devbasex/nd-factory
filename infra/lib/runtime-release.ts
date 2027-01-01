import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { GuardConfig } from "./assembly-check.ts";
import { type AwsCli, awsCli, guardConfigFrom, required } from "./deploy-guard.ts";
import { isDatedVersion } from "@nd-factory/contracts/version";
import { deployedState, distributionSigner, publicKey, RELEASE_PARAMETER, type Signer } from "./response-key-chain.ts";

// 反映のステージが、応答キーの証明の後、cdk deploy の前に打つ（#700・#240）。起点のブランチの保護を確かめてから、nd ランタイムの版と
// SHA-256 のマニフェストを KMS の配布キーで署名し、アプリのスタックのパラメーターへ渡す値（<版>,<マニフェスト>）を標準出力へ出す。
// deploy-guard.ts と一緒に束ねるので、起点のブランチからは変えられない。
// 保護を確かめられないか署名できなければ、今の値を返して反映だけを続ける。マシンは今の版のまま動き、新しい版は配られない。
// 配布物が dev の番号なら、今の値の年月日の版（踏み台の版）を保ち、配布キーが替わったときだけ署名し直す（docs/nd-factory/release-channels.md の「登録済みの PC を切り替える手順」）

// テンプレートの Metadata のうち、配る nd ランタイムの版と SHA-256 を持つキー（app-stack.ts が書く）
export const RELEASE_METADATA = "NdRuntime";

type Manifest = { version: string; sha256: string; container?: { version: string; sha256: string; protocol: number } };
export type ManifestParts = {
  signRuntimeManifest: (signer: Signer, manifest: Manifest) => Promise<string>;
  verifyRuntimeManifest: (manifest: string, distributionKey: string) => Promise<Manifest | null>;
  fingerprintOf: (jwk: Signer["jwk"]) => Promise<string>;
  derToRaw: (der: Uint8Array) => Uint8Array;
};
export type ReleaseIo = { aws: AwsCli; fetch: typeof fetch; sleep: (ms: number) => Promise<unknown>; log: (line: string) => void };

const REQUEST_TIMEOUT_MS = 10_000;
// 上限のほかの理由で読めないときは、間を空けて数回だけ試す
const RETRY_WAITS_MS = [2_000, 10_000, 30_000];
// 認証の無い要求は、送り元の IP アドレスごとに 1 時間の数が限られ、その IP はほかの利用者と共有している。
// token を持たずに済むよう、上限が戻るまで待つ（docs/nd-factory/detail/pipeline.md の「決めたことと理由」）。
// 戻る時刻は長くても 1 時間先なので、1 回の読み取りで待つ合計をその少し上で切る
const LIMIT_WAIT_TOTAL_MS = 61 * 60_000;
// 戻る時刻が分からないときに待つ長さで、待つ長さの下限でもある（GitHub は 1 分以上空けるよう求めている）
const LIMIT_WAIT_MIN_S = 60;
// GitHub の時刻は秒の単位なので、戻る時刻を確かに過ぎるまでの余り
const LIMIT_WAIT_MARGIN_S = 2;
// 1 つでも欠ければ、Pull Request と CI を通らない変更が起点へ入り得る
const REQUIRED_RULES = ["pull_request", "required_status_checks", "non_fast_forward", "deletion"] as const;

type Rule = { type?: string; parameters?: { required_status_checks?: unknown[] } };

// 上限に当たって断られた応答なら、次に読むまで待つ秒数。ほかの応答なら null。
// 残りの時間は応答の中の時刻どうしの差で数え、この機械の時計のずれを受けない
function limitWaitSeconds({ status, headers }: Response, body: string): number | null {
  if (status !== 403 && status !== 429) return null;
  const retryAfter = Number(headers.get("retry-after"));
  const spent = headers.get("x-ratelimit-remaining") === "0";
  if (!(retryAfter > 0) && !spent && status !== 429 && !/rate limit/i.test(body)) return null;
  const left = retryAfter > 0 ? retryAfter : spent ? Number(headers.get("x-ratelimit-reset")) - Date.parse(headers.get("date") ?? "") / 1000 : 0;
  return Math.max(LIMIT_WAIT_MIN_S, Number.isFinite(left) ? Math.ceil(left) + LIMIT_WAIT_MARGIN_S : 0);
}

// 断られた理由。応答の本文は出さず、ヘッダーは数だけを出す
function refusal({ status, headers }: Response, limitWait: number | null): string {
  const count = (name: string) => /^\d+$/.exec(headers.get(name) ?? "")?.[0] ?? "不明";
  const counts = `1 時間の上限 ${count("x-ratelimit-limit")} 回・残り ${count("x-ratelimit-remaining")} 回`;
  if (limitWait !== null) return `GitHub が ${status} を返した。認証なしの読み取りの上限に当たった。${counts}`;
  if ([401, 403, 404].includes(status)) return `GitHub が ${status} を返した。上限ではなく、読む権限が無いか、リポジトリが公開でない。${counts}`;
  return `GitHub が ${status} を返した`;
}

type RulesAnswer = { rules: Rule[] } | { reason: string; limitWait: number | null };

async function readRules(url: string, io: ReleaseIo): Promise<RulesAnswer> {
  try {
    const response = await io.fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "nd-factory-deploy" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (response.ok) {
      const body: unknown = await response.json();
      if (Array.isArray(body)) return { rules: body as Rule[] };
    }
    const limitWait = response.ok ? null : limitWaitSeconds(response, await response.text().catch(() => ""));
    return { reason: refusal(response, limitWait), limitWait };
  } catch (e) {
    return { reason: e instanceof Error ? e.name : String(e), limitWait: null };
  }
}

// 起点のブランチに今効いているルールを読む。公開リポジトリでは認証なしで読める（非公開なら 404 になり、署名しない）
async function branchRules(config: GuardConfig, io: ReleaseIo): Promise<Rule[]> {
  const url = `https://api.github.com/repos/${config.repository}/rules/branches/${encodeURIComponent(config.branch)}?per_page=100`;
  const retries = [...RETRY_WAITS_MS];
  let limitLeft = LIMIT_WAIT_TOTAL_MS;
  for (;;) {
    const answer = await readRules(url, io);
    if ("rules" in answer) return answer.rules;
    const { reason, limitWait } = answer;
    if (limitWait !== null && limitWait * 1000 <= limitLeft) {
      io.log(`起点のブランチの保護をまだ読めない（${reason}）。上限が戻るまで ${limitWait} 秒待つ`);
      limitLeft -= limitWait * 1000;
      await io.sleep(limitWait * 1000);
      continue;
    }
    // 待ち切っても上限のままなら、間を空けても戻らない
    const wait = limitWait === null ? retries.shift() : undefined;
    if (wait === undefined) throw new Error(`起点のブランチの保護を読めない（${reason}）`);
    await io.sleep(wait);
  }
}

// 起点のブランチへ直に push でき、CI を通らない変更が入り得るなら投げる（#240 の決定。machine-security.md の「配布物の署名」）
export async function checkProtectedBranch(config: GuardConfig, io: ReleaseIo): Promise<void> {
  const rules = await branchRules(config, io);
  const missing = REQUIRED_RULES.filter(
    (type) => !rules.some((rule) => rule.type === type && (type !== "required_status_checks" || (rule.parameters?.required_status_checks?.length ?? 0) > 0)),
  );
  if (missing.length > 0) throw new Error(`起点のブランチの保護に ${missing.join("・")} が無い`);
}

export async function runtimeRelease(config: GuardConfig, template: unknown, parts: ManifestParts, io: ReleaseIo): Promise<string> {
  const { Parameters: parameters, Metadata: metadata } = template as { Parameters?: Record<string, unknown>; Metadata?: Record<string, unknown> };
  const built = metadata?.[RELEASE_METADATA] as Manifest | undefined;
  // この仕組みを知らない版へ戻す反映。テンプレートに無いパラメーターを渡すと CloudFormation が拒む
  if (parameters?.[RELEASE_PARAMETER] === undefined || built === undefined) {
    io.log("nd ランタイムの配布: テンプレートがマニフェストを受けないので、署名しない");
    return "";
  }
  // 読めなければ投げて反映を止める。今の値が分からないまま反映すると、踏み台の版が消える
  const { release: current, distributionKey, previousDistributionKey } = await deployedState(config, io.aws);
  try {
    if (!distributionKey) {
      io.log("nd ランタイムの配布: 配布キーがまだ無い。この反映で鍵を作り、次の反映から署名を始める");
      return current;
    }
    const signedBy = async (arn: string) => await parts.verifyRuntimeManifest(current.split(",")[1] ?? "", await parts.fingerprintOf(await publicKey(config, arn, io.aws)));
    const signed = await signedBy(distributionKey);
    // dev の番号の版は Release Manifest で配る。ここでは最後の年月日の版を、踏み台として配り続ける。置き場やスタックの値を信じず、配布キーの署名が合うものだけを引き継ぐ
    const dated = isDatedVersion(built.version);
    const manifest = dated ? built : (signed ?? (previousDistributionKey ? await signedBy(previousDistributionKey) : null));
    if (manifest === null) throw new Error("踏み台にする、署名の合う年月日の版が無い");
    // 同じ中身に今の配布キーで署名してあれば、署名し直さない。配布キーを替えた後は、新しい鍵で署名し直す
    // （マシンは固定した配布キーでマニフェストを確かめる。machine-security.md の「配布キーを替える」）
    if (isDeepStrictEqual(signed, manifest)) {
      io.log(`nd ランタイムの配布: 版 ${manifest.version} は署名済み`);
      return current;
    }
    // 踏み台は、保護を確かめて署名した中身のままなので、確かめ直さない
    if (dated) await checkProtectedBranch(config, io);
    const jws = await distributionSigner(config, distributionKey, parts.derToRaw, io.aws, (signer) => parts.signRuntimeManifest(signer, manifest));
    io.log(`nd ランタイムの配布: 版 ${manifest.version} のマニフェストに署名した`);
    return `${manifest.version},${jws}`;
  } catch (e) {
    io.log(`警告: nd ランタイムの配布物に署名しない（${e instanceof Error ? e.message : String(e)}）。配っている版を変えずに反映を続ける`);
    return current;
  }
}

/**
 * 標準出力は渡す値だけにし、経過は標準エラー出力へ出す
 * @public pipeline-stack.ts の束ねる起点（文字列）が呼ぶので、使わない export とみなされる
 */
export async function mainRelease(parts: ManifestParts): Promise<void> {
  try {
    const dir = process.argv[2];
    if (!dir) throw new Error("合成の結果の置き場の指定が無い");
    const config = guardConfigFrom(required(process.env, "ND_GUARD_CONFIG"));
    const template: unknown = JSON.parse(await readFile(join(dir, `${config.appStack}.template.json`), "utf8"));
    process.stdout.write(await runtimeRelease(config, template, parts, { aws: awsCli, fetch, sleep: delay, log: (line) => console.error(line) }));
  } catch (e) {
    console.error(`反映しない: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
