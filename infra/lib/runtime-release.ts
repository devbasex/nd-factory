import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { GuardConfig } from "./assembly-check.ts";
import { type AwsCli, awsCli, guardConfigFrom, required } from "./deploy-guard.ts";
import type { JsonWebKey } from "node:crypto";
import { deployedState, distributionSigner, publicKey, RELEASE_PARAMETER, type Signer } from "./response-key-chain.ts";

// 反映のステージが、応答キーの証明の後、cdk deploy の前に打つ（#700・#240）。起点のブランチの保護を確かめてから、nd ランタイムの版と
// SHA-256 のマニフェストを KMS の配布キーで署名し、アプリのスタックのパラメーターへ渡す値（<版>,<マニフェスト>）を標準出力へ出す。
// deploy-guard.ts と一緒に束ねるので、起点のブランチからは変えられない。
// 保護を確かめられないか署名できなければ、空を返して反映だけを続ける。マシンは今の版のまま動き、新しい版は配られない

// テンプレートの Metadata のうち、配る nd ランタイムの版と SHA-256 を持つキー（app-stack.ts が書く）
export const RELEASE_METADATA = "NdRuntime";

type Manifest = { version: string; sha256: string; container?: { version: string; sha256: string; protocol: number } };
export type ManifestParts = {
  signRuntimeManifest: (signer: Signer, manifest: Manifest) => Promise<string>;
  derToRaw: (der: Uint8Array) => Uint8Array;
};
export type ReleaseIo = { aws: AwsCli; fetch: typeof fetch; sleep: (ms: number) => Promise<unknown>; log: (line: string) => void };

const REQUEST_TIMEOUT_MS = 10_000;
// GitHub の認証の無い要求は、送り元の IP アドレスごとに数が限られる。間を空けて数回だけ試す
const RETRY_WAITS_MS = [2_000, 10_000, 30_000];
// 1 つでも欠ければ、Pull Request と CI を通らない変更が起点へ入り得る
const REQUIRED_RULES = ["pull_request", "required_status_checks", "non_fast_forward", "deletion"] as const;

type Rule = { type?: string; parameters?: { required_status_checks?: unknown[] } };

// 起点のブランチに今効いているルールを読む。公開リポジトリでは認証なしで読める（非公開なら 404 になり、署名しない）
async function branchRules(config: GuardConfig, io: ReleaseIo): Promise<Rule[]> {
  const url = `https://api.github.com/repos/${config.repository}/rules/branches/${encodeURIComponent(config.branch)}?per_page=100`;
  let reason = "";
  for (const wait of [0, ...RETRY_WAITS_MS]) {
    if (wait > 0) await io.sleep(wait);
    try {
      const response = await io.fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "nd-factory-deploy" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      const body: unknown = response.ok ? await response.json() : null;
      if (Array.isArray(body)) return body as Rule[];
      reason = `GitHub が ${response.status} を返した`;
    } catch (e) {
      reason = e instanceof Error ? e.name : String(e);
    }
  }
  throw new Error(`起点のブランチの保護を読めない（${reason}）`);
}

// 起点のブランチへ直に push でき、CI を通らない変更が入り得るなら投げる（#240 の決定。machine-security.md の「配布物の署名」）
export async function checkProtectedBranch(config: GuardConfig, io: ReleaseIo): Promise<void> {
  const rules = await branchRules(config, io);
  const missing = REQUIRED_RULES.filter(
    (type) => !rules.some((rule) => rule.type === type && (type !== "required_status_checks" || (rule.parameters?.required_status_checks?.length ?? 0) > 0)),
  );
  if (missing.length > 0) throw new Error(`起点のブランチの保護に ${missing.join("・")} が無い`);
}

// 前の反映が、同じ中身に今の配布キーで署名した値か。同じなら署名し直さない。配布キーを替えた後は、新しい鍵で署名し直す
// （マシンは固定した配布キーでマニフェストを確かめる。machine-security.md の「配布キーを替える」）
function signedFor(current: string, manifest: Manifest, key: JsonWebKey): boolean {
  try {
    const [header = "", payload = ""] = current.split(",")[1]?.split(".") ?? [];
    const decode = (part: string): unknown => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    const claims = decode(payload) as Partial<Manifest>;
    const { jwk } = decode(header) as { jwk?: JsonWebKey };
    return claims.version === manifest.version && claims.sha256 === manifest.sha256 && isDeepStrictEqual(claims.container, manifest.container) && jwk?.x === key.x && jwk?.y === key.y;
  } catch {
    return false;
  }
}

export async function runtimeRelease(config: GuardConfig, template: unknown, parts: ManifestParts, io: ReleaseIo): Promise<string> {
  const { Parameters: parameters, Metadata: metadata } = template as { Parameters?: Record<string, unknown>; Metadata?: Record<string, unknown> };
  const manifest = metadata?.[RELEASE_METADATA] as Manifest | undefined;
  // この仕組みを知らない版へ戻す反映。テンプレートに無いパラメーターを渡すと CloudFormation が拒む
  if (parameters?.[RELEASE_PARAMETER] === undefined || manifest === undefined) {
    io.log("nd ランタイムの配布: テンプレートがマニフェストを受けないので、署名しない");
    return "";
  }
  try {
    const { release: current, distributionKey } = await deployedState(config, io.aws);
    if (!distributionKey) {
      io.log("nd ランタイムの配布: 配布キーがまだ無い。この反映で鍵を作り、次の反映から署名を始める");
      return "";
    }
    if (signedFor(current, manifest, await publicKey(config, distributionKey, io.aws))) {
      io.log(`nd ランタイムの配布: 版 ${manifest.version} は署名済み`);
      return current;
    }
    await checkProtectedBranch(config, io);
    const signed = await distributionSigner(config, distributionKey, parts.derToRaw, io.aws, (signer) => parts.signRuntimeManifest(signer, manifest));
    io.log(`nd ランタイムの配布: 版 ${manifest.version} のマニフェストに署名した`);
    return `${manifest.version},${signed}`;
  } catch (e) {
    io.log(`警告: nd ランタイムの配布物に署名しない（${e instanceof Error ? e.message : String(e)}）。マシンへ新しい版を配らずに反映を続ける`);
    return "";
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
