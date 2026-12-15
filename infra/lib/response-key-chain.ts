import { createPublicKey, type JsonWebKey, verify } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuardConfig } from "./assembly-check.ts";
import { type AwsCli, assume, awsCli, awsJson, errorCode, guardConfigFrom, required } from "./deploy-guard.ts";

// 反映のステージが、直前の検査の後、cdk deploy の前に打つ。KMS の配布キーで応答キーを証明し、アプリのスタックの
// パラメーターへ渡す値（RESPONSE_KEY_CHAIN）を標準出力へ出す。deploy-guard.ts と一緒に束ねるので、起点のブランチからは変えられない。
// 反映のたびに作り直し、作れなければ今の値を保つ。まだ始めていない設置では、空（署名なし）のまま反映が続く

export const CHAIN_PARAMETER = "ResponseKeyChain";
export const RELEASE_PARAMETER = "RuntimeRelease";
export const DISTRIBUTION_KEY_OUTPUT = "DistributionKeyArn";
export const RESPONSE_KEY_OUTPUT = "ResponseKeyArn";

const CERTIFICATE_LIFETIME_SECONDS = 365 * 86_400;

export type Signer = { jwk: JsonWebKey; sign: (data: Uint8Array) => Promise<Uint8Array> };

// packages/core の署名の部品。infra は core を import しないので、束ねるとき（pipeline-stack.ts の bundleDeployGuard）に渡す
type SignatureParts = {
  certifyKey: (signer: Signer, use: "response_key", subject: JsonWebKey, expiresAt: number) => Promise<string>;
  derToRaw: (der: Uint8Array) => Uint8Array;
};

type StackState = { chain: string; release: string; distributionKey: string | undefined; responseKey: string | undefined };

// 反映済みのアプリのスタックの、今の証明・配っている nd ランタイムのマニフェスト・2 つの鍵の ARN。読めなければ投げて反映を止める。今の証明が分からないまま
// 空で反映すると、署名を始めた設置のマシンが、すべて応答を受けなくなる
export async function deployedState(config: GuardConfig, aws: AwsCli): Promise<StackState> {
  const env = await assume(config, config.appArns.deployRole, "反映のロール", aws);
  const args = ["cloudformation", "describe-stacks", "--stack-name", config.appStack, "--region", config.region];
  const result = await aws([...args, "--output", "json"], env);
  if (result.status !== 0) {
    if (errorCode(result.stderr) === "ValidationError" && /does not exist/.test(result.stderr)) {
      return { chain: "", release: "", distributionKey: undefined, responseKey: undefined };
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
    distributionKey: output(DISTRIBUTION_KEY_OUTPUT),
    responseKey: output(RESPONSE_KEY_OUTPUT),
  };
}

async function publicKey(config: GuardConfig, keyArn: string, aws: AwsCli): Promise<JsonWebKey> {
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
    const jws = await signWith({ jwk, sign });
    const dot = jws.lastIndexOf(".");
    const key = { key: jwk, format: "jwk", dsaEncoding: "ieee-p1363" } as const;
    if (!verify("sha256", Buffer.from(jws.slice(0, dot)), key, Buffer.from(jws.slice(dot + 1), "base64url"))) {
      throw new Error("作った署名が配布キーと合わない");
    }
    return jws;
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
  const { chain: current, distributionKey, responseKey } = await deployedState(config, aws);
  if (!distributionKey || !responseKey) {
    log("応答の署名: 鍵がまだ無い。この反映で鍵を作り、次の反映から署名を始める");
    return current;
  }
  try {
    const expiresAt = Math.floor(nowMs / 1000) + CERTIFICATE_LIFETIME_SECONDS;
    const chain = await distributionSigner(config, distributionKey, parts.derToRaw, aws, async (signer) =>
      parts.certifyKey(signer, "response_key", await publicKey(config, responseKey, aws), expiresAt),
    );
    log("応答の署名: 応答キーの証明を作った（期限 1 年）");
    return chain;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    log(`警告: 応答キーの証明を作れない（${reason}）。${current === "" ? "署名を始めずに" : "今の証明のまま"}反映を続ける`);
    return current;
  }
}

// 標準出力は証明だけにし、経過は標準エラー出力へ出す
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
