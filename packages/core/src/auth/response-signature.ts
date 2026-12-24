import { calculateJwkThumbprint, compactVerify, EmbeddedJWK, type JWK } from "jose";
import type { Clock } from "../clock.ts";
import { bodyDigest, signJws, type DpopSigner } from "./dpop.ts";

// 応答の署名の部品（docs/nd-factory/detail/machine-security.md の「応答の署名」）。API が応答に署名し、nd ランタイムが検証する。
// 配布キー → 応答キー → 短命キー → 応答の順に、上のキーが下のキーのフィンガープリントに署名する。どの JWS も、署名したキーの公開鍵をヘッダに持つ。
// nd ランタイムでも動くよう node: の組み込みを読まない

/** 応答の署名（JWS）を載せるヘッダ */
export const RESPONSE_SIGNATURE_HEADER = "ND-Response-Signature";
/** 短命キーの証明・応答キーの証明・配布キーの切り替えの宣言を、この順にコンマでつないで載せるヘッダ */
export const RESPONSE_CHAIN_HEADER = "ND-Response-Chain";
/** 本文のほかに署名に入れる応答のヘッダ（nd ランタイムが読むもの） */
export const SIGNED_HEADERS = ["dpop-nonce", "retry-after", "nd-runtime-min-version"] as const;

const SHORT_KEY_LIFETIME_SECONDS = 86_400;
// 残りがこれより短くなったら、短命キーを作り直す
const SHORT_KEY_RENEW_SECONDS = 3_600;
const IAT_SKEW_SECONDS = 300;
// 配布キーを切り替えた直後に、前のキーの応答が来ても知らせない長さ
const SWITCH_GRACE_MS = 300_000;

// 用途ごとの印。ある用途の署名を、ほかの用途に使えないようにする
const RESPONSE_TYP = "nd-response+jwt";
/** 上のキーが、下のキーを証明する JWS の用途。declaration は、配布キーの切り替えの宣言 */
const CERTIFICATE_TYP = { response_key: "nd-response-key+jwt", short_key: "nd-short-key+jwt", declaration: "nd-distribution-key+jwt" } as const;

export type KeySigner = { readonly jwk: JWK; readonly sign: DpopSigner };

export const fingerprintOf = (jwk: JWK): Promise<string> => calculateJwkThumbprint(jwk, "sha256");

/**
 * signer が subject のキーを証明する。配布キーの切り替えの宣言は、古いキーが新しいキーを、新しいキーが古いキーを証明した 2 つの組である。
 * expiresAt は UNIX の秒
 */
export function certifyKey(signer: KeySigner, use: keyof typeof CERTIFICATE_TYP, subject: JWK, expiresAt: number): Promise<string> {
  return fingerprintOf(subject).then((key) => signJws(CERTIFICATE_TYP[use], signer.jwk, { key, exp: expiresAt }, signer.sign));
}

/**
 * 配布キーの切り替えの宣言（古いキーが新しいキーを、新しいキーが古いキーを証明した組）を、コンマでつないで返す。
 * nd ランタイムは宣言の期限を見ないので、期限を入れない（止まっていたマシンが、何年後でも追いつけるようにする）
 */
export async function declareSwitch(previous: KeySigner, next: KeySigner): Promise<string> {
  const declare = async (signer: KeySigner, subject: KeySigner) => signJws(CERTIFICATE_TYP.declaration, signer.jwk, { key: await fingerprintOf(subject.jwk) }, signer.sign);
  return (await Promise.all([declare(previous, next), declare(next, previous)])).join(",");
}

type Response = {
  /** 要求の URL（応答の宛先） */
  readonly url: string;
  /** 要求の ID（要求の nonce のヘッダの値） */
  readonly requestNonce: string;
  readonly status: number;
  readonly body: Uint8Array;
  /** 応答のヘッダの値。無ければ null */
  readonly header: (name: string) => string | null;
};

async function claimsOf(response: Response): Promise<Record<string, unknown>> {
  return {
    htu: response.url,
    rqn: response.requestNonce,
    status: response.status,
    bdh: await bodyDigest(response.body),
    headers: SIGNED_HEADERS.map((name) => response.header(name)),
  };
}

/** 応答に足すヘッダを作る */
export type ResponseSigner = (response: Response) => Promise<Readonly<Record<string, string>>>;

/**
 * 短命キーをメモリに作り、応答ごとに署名する。応答キーを使うのは、短命キーを証明するときだけ。
 * chain は応答キーの証明。declarations は、あれば切り替えの宣言（旧・新の組を古い順に）をコンマでつないだものを返す。空なら宣言を付けない
 */
export function createResponseSigner(deps: {
  readonly chain: string;
  readonly declarations?: () => Promise<string>;
  readonly responseKey: () => Promise<KeySigner>;
  readonly clock: Clock;
}): ResponseSigner {
  let held: { readonly expiresAt: number; readonly key: Promise<{ signer: KeySigner; certificate: string }> } | null = null;
  const create = async (expiresAt: number): Promise<{ signer: KeySigner; certificate: string }> => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const signer: KeySigner = {
      jwk: (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JWK,
      sign: async (data) => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data as Uint8Array<ArrayBuffer>)),
    };
    return { signer, certificate: await certifyKey(await deps.responseKey(), "short_key", signer.jwk, expiresAt) };
  };
  return async (response) => {
    const iat = Math.floor(deps.clock.epochMs() / 1000);
    if (held === null || held.expiresAt - iat < SHORT_KEY_RENEW_SECONDS) {
      const expiresAt = iat + SHORT_KEY_LIFETIME_SECONDS;
      held = { expiresAt, key: create(expiresAt) };
    }
    const using = held;
    try {
      const { signer, certificate } = await using.key;
      const declarations = deps.declarations === undefined ? "" : await deps.declarations();
      const signature = await signJws(RESPONSE_TYP, signer.jwk, { ...(await claimsOf(response)), iat }, signer.sign);
      return { [RESPONSE_SIGNATURE_HEADER]: signature, [RESPONSE_CHAIN_HEADER]: [certificate, deps.chain, ...(declarations === "" ? [] : [declarations])].join(",") };
    } catch (error) {
      // 失敗した短命キーを控えず、次の応答で作り直す
      if (held === using) held = null;
      throw error;
    }
  };
}

/** nd ランタイムが固定した配布キー（フィンガープリント）と、切り替える前のキー */
export type ResponseTrust = { readonly key: string; readonly previous?: { readonly key: string; readonly switched_at: number } | undefined };

export type ResponseVerdict =
  | { readonly ok: true; readonly trust: ResponseTrust }
  // clock は、署名と宛先は合い、時刻だけが外れた。previous_key は、切り替えの直後に前の配布キーの応答が来た
  | { readonly ok: false; readonly reason: "unsigned" | "invalid" | "clock" | "previous_key" };

const invalid = { ok: false, reason: "invalid" } as const;

// JWS の署名と用途を確かめ、署名したキーのフィンガープリントと中身を返す。合わなければ投げる
export async function openJws(jws: string | undefined, typ: string): Promise<{ signer: string; claims: Record<string, unknown> }> {
  const { payload, protectedHeader } = await compactVerify(jws ?? "", EmbeddedJWK, { algorithms: ["ES256"] });
  if (protectedHeader.typ !== typ || protectedHeader.jwk === undefined) throw new Error("JWS の用途が違う");
  return { signer: await fingerprintOf(protectedHeader.jwk), claims: JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown> };
}

// 固定したキー from から宣言をたどり、to まで届くか
async function declared(declarations: readonly string[], from: string, to: string): Promise<boolean> {
  let key = from;
  for (let i = 0; i < declarations.length && key !== to; i += 2) {
    const [byOld, byNew] = await Promise.all([openJws(declarations[i], CERTIFICATE_TYP.declaration), openJws(declarations[i + 1], CERTIFICATE_TYP.declaration)]);
    if (byOld.signer === key && byOld.claims["key"] === byNew.signer && byNew.claims["key"] === key) key = byNew.signer;
  }
  return key === to;
}

/** 応答を検証する。trust が null なら、まだ配布キーを固定していないので、署名の合う最初の応答のキーを固定する。固定した後の trust を返す */
export async function verifyResponse(response: Response, trust: ResponseTrust | null, nowMs: number): Promise<ResponseVerdict> {
  const signature = response.header(RESPONSE_SIGNATURE_HEADER);
  if (signature === null) return { ok: false, reason: "unsigned" };
  try {
    const [shortKey, responseKey, ...declarations] = (response.header(RESPONSE_CHAIN_HEADER) ?? "").split(",");
    const [signed, short, root] = await Promise.all([openJws(signature, RESPONSE_TYP), openJws(shortKey, CERTIFICATE_TYP.short_key), openJws(responseKey, CERTIFICATE_TYP.response_key)]);
    if (signed.signer !== short.claims["key"] || short.signer !== root.claims["key"]) return invalid;
    const { iat, ...claims } = signed.claims;
    if (JSON.stringify(claims) !== JSON.stringify(await claimsOf(response))) return invalid;

    const previous = trust?.previous;
    const isPrevious = previous?.key === root.signer && nowMs - previous.switched_at <= SWITCH_GRACE_MS;
    const known = trust === null || trust.key === root.signer;
    if (!known && !isPrevious && !(await declared(declarations, trust.key, root.signer))) return invalid;

    const now = nowMs / 1000;
    const valid = (exp: unknown): boolean => typeof exp === "number" && exp > now;
    if (typeof iat !== "number" || Math.abs(iat - now) > IAT_SKEW_SECONDS || !valid(short.claims["exp"]) || !valid(root.claims["exp"])) return { ok: false, reason: "clock" };
    if (!known && isPrevious) return { ok: false, reason: "previous_key" };
    if (trust === null) return { ok: true, trust: { key: root.signer } };
    return { ok: true, trust: known ? trust : { key: root.signer, previous: { key: trust.key, switched_at: nowMs } } };
  } catch {
    return invalid;
  }
}

/** chain（応答キーの証明から始まる）に署名した配布キーのフィンガープリント */
export async function distributionKeyOf(chain: string): Promise<string> {
  return (await openJws(chain.split(",")[0], CERTIFICATE_TYP.response_key)).signer;
}
