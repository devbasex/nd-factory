import { createPublicKey, type JsonWebKey, verify } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuardConfig } from "./assembly-check.ts";
import { type AwsCli, assume, awsCli, awsJson, errorCode, guardConfigFrom, required } from "./deploy-guard.ts";

// 反映のステージが、直前の検査の後、cdk deploy の前に打つ。KMS の配布キーで応答キーを証明し、アプリのスタックの
// パラメーターへ渡す値（RESPONSE_KEY_CHAIN）を標準出力へ出す。deploy-guard.ts と一緒に束ねるので、起点のブランチからは変えられない。
// 反映のたびに作り直し、作れなければ今の値を保つ。まだ始めていない設置では、空（署名なし）のまま反映が続く。
// 値は「応答キーの証明,宣言,宣言,…」。配布キーの世代が替わったら、前の世代と今の世代の両方の鍵で切り替えの宣言を作って後ろへ積む
// （docs/nd-factory/detail/machine-security.md の「配布キーを替える」）

export const CHAIN_PARAMETER = "ResponseKeyChain";
export const RELEASE_PARAMETER = "RuntimeRelease";
// dev のチャンネルが指す Release Manifest の通し番号（release-manifest.ts）
export const CHANNEL_PARAMETER = "ReleaseChannelDev";
// その Release Manifest の nd ランタイムの版。前の版を引き継ぐので合成では決まらず、API は渡す版をここから読む
export const CHANNEL_RUNTIME_PARAMETER = "ReleaseChannelDevRuntime";
// Release Manifest の置き場（フロントの配信のバケット）の名前
export const WEB_BUCKET_OUTPUT = "WebBucketName";
export const DISTRIBUTION_KEY_OUTPUT = "DistributionKeyArn";
// 前の世代の配布キー。世代を上げた設置だけが持つ
export const PREVIOUS_DISTRIBUTION_KEY_OUTPUT = "PreviousDistributionKeyArn";
export const RESPONSE_KEY_OUTPUT = "ResponseKeyArn";

const CERTIFICATE_LIFETIME_SECONDS = 365 * 86_400;
// CloudFormation のパラメーターの値の上限。超える分は、古い宣言から外す（約 4 回の切り替えまで積める）
export const MAX_CHAIN_BYTES = 4096;

export type Signer = { jwk: JsonWebKey; sign: (data: Uint8Array) => Promise<Uint8Array> };

// packages/core の署名の部品。infra は core を import しないので、束ねるとき（pipeline-stack.ts の bundleDeployGuard）に渡す
type SignatureParts = {
  certifyKey: (signer: Signer, use: "response_key", subject: JsonWebKey, expiresAt: number) => Promise<string>;
  declareSwitch: (previous: Signer, next: Signer) => Promise<string>;
  distributionKeyOf: (chain: string) => Promise<string>;
  fingerprintOf: (jwk: JsonWebKey) => Promise<string>;
  derToRaw: (der: Uint8Array) => Uint8Array;
};

type StackState = { chain: string; release: string; channel: string; channelRuntime: string; webBucket: string | undefined; distributionKey: string | undefined; previousDistributionKey: string | undefined; responseKey: string | undefined };

// 反映済みのアプリのスタックの、今の証明・配っている nd ランタイムのマニフェスト・チャンネルの指し先・置き場・鍵の ARN。読めなければ投げて反映を止める。今の証明が分からないまま
// 空で反映すると、署名を始めた設置のマシンが、すべて応答を受けなくなる
export function deployedState(config: GuardConfig, aws: AwsCli): Promise<StackState> {
  return stackState(config, config.appArns.deployRole, "反映のロール", aws);
}

export async function stackState(config: Pick<GuardConfig, "region" | "appStack">, roleArn: string, what: string, aws: AwsCli): Promise<StackState> {
  const env = await assume(config, roleArn, what, aws);
  const args = ["cloudformation", "describe-stacks", "--stack-name", config.appStack, "--region", config.region];
  const result = await aws([...args, "--output", "json"], env);
  if (result.status !== 0) {
    if (errorCode(result.stderr) === "ValidationError" && /does not exist/.test(result.stderr)) {
      return { chain: "", release: "", channel: "", channelRuntime: "", webBucket: undefined, distributionKey: undefined, previousDistributionKey: undefined, responseKey: undefined };
    }
    throw new Error(`aws cloudformation describe-stacks に失敗した（${errorCode(result.stderr)}）`);
  }
  const { Stacks: stacks } = JSON.parse(result.stdout) as {
    Stacks?: Array<{
      Parameters?: Array<{ ParameterKey?: string; ParameterValue?: string }>;
      Outputs?: Array<{ OutputKey?: string; OutputValue?: string }>;
    }>;
  };
  const stack = stacks?.[0];
  if (!stack) throw new Error("aws cloudformation describe-stacks の応答にスタックが無い");
  const output = (key: string) => stack.Outputs?.find((o) => o.OutputKey === key)?.OutputValue;
  const parameter = (key: string) => stack.Parameters?.find((p) => p.ParameterKey === key)?.ParameterValue ?? "";
  return {
    chain: parameter(CHAIN_PARAMETER),
    release: parameter(RELEASE_PARAMETER),
    channel: parameter(CHANNEL_PARAMETER),
    channelRuntime: parameter(CHANNEL_RUNTIME_PARAMETER),
    webBucket: output(WEB_BUCKET_OUTPUT),
    distributionKey: output(DISTRIBUTION_KEY_OUTPUT),
    previousDistributionKey: output(PREVIOUS_DISTRIBUTION_KEY_OUTPUT),
    responseKey: output(RESPONSE_KEY_OUTPUT),
  };
}

export async function publicKey(config: GuardConfig, keyArn: string, aws: AwsCli): Promise<JsonWebKey> {
  const args = ["kms", "get-public-key", "--key-id", keyArn, "--region", config.region];
  const { PublicKey: der } = await awsJson<{ PublicKey?: string }>(aws, args);
  if (!der) throw new Error("KMS が公開鍵を返さない");
  return createPublicKey({ key: Buffer.from(der, "base64"), format: "der", type: "spki" }).export({ format: "jwk" });
}

// KMS の鍵で署名する signer を作って渡し、できた JWS の署名を確かめてから返す。合わないものを配ると、マシンが受けなくなる
export async function distributionSigner(
  config: GuardConfig,
  keyArn: string,
  derToRaw: SignatureParts["derToRaw"],
  aws: AwsCli,
  signWith: (signer: Signer) => Promise<string>,
): Promise<string> {
  return await withKmsSigner(config, keyArn, derToRaw, aws, async (signer) => {
    const jws = await signWith(signer);
    assertSignedBy(jws, signer.jwk);
    return jws;
  });
}

function assertSignedBy(jws: string, jwk: JsonWebKey): void {
  const dot = jws.lastIndexOf(".");
  const key = { key: jwk, format: "jwk", dsaEncoding: "ieee-p1363" } as const;
  if (!verify("sha256", Buffer.from(jws.slice(0, dot)), key, Buffer.from(jws.slice(dot + 1), "base64url"))) {
    throw new Error("作った署名が配布キーと合わない");
  }
}

// KMS の鍵で署名する signer を作って渡す。署名する中身は一時の置き場に書いて KMS へ渡し、終わったら消す
async function withKmsSigner<T>(config: GuardConfig, keyArn: string, derToRaw: SignatureParts["derToRaw"], aws: AwsCli, use: (signer: Signer) => Promise<T>): Promise<T> {
  const jwk = await publicKey(config, keyArn, aws);
  const work = await mkdtemp(join(tmpdir(), "nd-sign-"));
  try {
    const sign = async (data: Uint8Array) => {
      const message = join(work, "message");
      await writeFile(message, data);
      const { Signature: der } = await awsJson<{ Signature?: string }>(aws, [
        "kms",
        "sign",
        "--key-id",
        keyArn,
        "--message",
        `fileb://${message}`,
        "--message-type",
        "RAW",
        "--signing-algorithm",
        "ECDSA_SHA_256",
        "--region",
        config.region,
      ]);
      if (!der) throw new Error("KMS が署名を返さない");
      return derToRaw(Buffer.from(der, "base64"));
    };
    return await use({ jwk, sign });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function responseKeyChain(
  config: GuardConfig,
  template: unknown,
  parts: SignatureParts,
  aws: AwsCli,
  nowMs: number,
  log: (line: string) => void,
): Promise<string> {
  // 署名を知らない版へ戻す反映。テンプレートに無いパラメーターを渡すと CloudFormation が拒む
  if ((template as { Parameters?: Record<string, unknown> }).Parameters?.[CHAIN_PARAMETER] === undefined) {
    log("応答の署名: テンプレートが証明を受けないので、署名しない");
    return "";
  }
  const { chain: current, distributionKey, previousDistributionKey, responseKey } = await deployedState(config, aws);
  if (!distributionKey || !responseKey) {
    log("応答の署名: 鍵がまだ無い。この反映で鍵を作り、次の反映から署名を始める");
    return current;
  }
  try {
    const declarations = await nextDeclarations(config, parts, aws, current, { current: distributionKey, previous: previousDistributionKey }, log);
    const expiresAt = Math.floor(nowMs / 1000) + CERTIFICATE_LIFETIME_SECONDS;
    const certificate = await distributionSigner(config, distributionKey, parts.derToRaw, aws, async (signer) =>
      parts.certifyKey(signer, "response_key", await publicKey(config, responseKey, aws), expiresAt),
    );
    log("応答の署名: 応答キーの証明を作った（期限 1 年）");
    return [certificate, ...declarations].join(",");
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    log(`警告: 応答キーの証明を作れない（${reason}）。${current === "" ? "署名を始めずに" : "今の証明のまま"}反映を続ける`);
    return current;
  }
}

// 今の値の宣言に、要れば切り替えの宣言を足して返す。今の証明に署名した配布キーが今の世代の鍵なら、宣言をそのまま引き継ぐ。
// 前の世代の鍵なら、2 つの鍵で宣言を作って後ろへ積む。どちらでもなければ投げ、呼び手が今の値のまま反映を続ける（マシンは前の鍵の証明を受け続ける）
async function nextDeclarations(
  config: GuardConfig,
  parts: SignatureParts,
  aws: AwsCli,
  current: string,
  keys: { current: string; previous: string | undefined },
  log: (line: string) => void,
): Promise<string[]> {
  const [certificate = "", ...declarations] = current === "" ? [] : current.split(",");
  if (certificate === "") return [];
  const signedBy = await parts.distributionKeyOf(certificate);
  if (signedBy === (await parts.fingerprintOf(await publicKey(config, keys.current, aws)))) return declarations;
  const previous = keys.previous;
  if (previous === undefined || signedBy !== (await parts.fingerprintOf(await publicKey(config, previous, aws)))) {
    throw new Error("今の証明に署名した配布キーが、今の世代の鍵とも前の世代の鍵とも合わない。世代を 2 つ以上一度に上げたか、下げた");
  }
  const declaration = await withKmsSigner(config, previous, parts.derToRaw, aws, (old) =>
    withKmsSigner(config, keys.current, parts.derToRaw, aws, async (next) => {
      const pair = await parts.declareSwitch(old, next);
      const [byOld = "", byNew = ""] = pair.split(",");
      assertSignedBy(byOld, old.jwk);
      assertSignedBy(byNew, next.jwk);
      return [byOld, byNew];
    }),
  );
  const { kept, dropped } = withinLimit([...declarations, ...declaration], certificate.length);
  log(`配布キー: 前の世代の鍵から今の世代の鍵へ切り替えの宣言を作った（積んだ宣言 ${kept.length / 2} 組）`);
  if (dropped > 0) log(`配布キー: 上限（${MAX_CHAIN_BYTES} バイト）を超えるので、古い宣言を ${dropped} 組外した。外した鍵を固定したまま止まっていたマシンは、登録し直しになる`);
  return kept;
}

// 証明の分を空けて上限に収まるまで、古い宣言から組ごとに外す。証明は今の値と同じ長さで作り直す（JWS の長さは中身の形で決まる）
export function withinLimit(declarations: readonly string[], certificateLength: number): { kept: string[]; dropped: number } {
  let kept = [...declarations];
  let dropped = 0;
  while (kept.length > 0 && [certificateLength, ...kept.map((d) => d.length + 1)].reduce((a, b) => a + b, 0) > MAX_CHAIN_BYTES) {
    kept = kept.slice(2);
    dropped += 1;
  }
  return { kept, dropped };
}

// 標準出力は証明と宣言だけにし、経過は標準エラー出力へ出す
export async function mainChain(parts: SignatureParts, aws: AwsCli = awsCli): Promise<void> {
  try {
    const dir = process.argv[2];
    if (!dir) throw new Error("合成の結果の置き場の指定が無い");
    const config = guardConfigFrom(required(process.env, "ND_GUARD_CONFIG"));
    const template: unknown = JSON.parse(await readFile(join(dir, `${config.appStack}.template.json`), "utf8"));
    process.stdout.write(await responseKeyChain(config, template, parts, aws, Date.now(), (line) => console.error(line)));
  } catch (e) {
    console.error(`反映しない: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
