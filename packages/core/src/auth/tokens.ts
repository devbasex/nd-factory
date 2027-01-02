import { RETRY_POLICIES } from "@nd-factory/contracts/data";
import { DELEGATION_TOKEN_PREFIX, delegationToken, MACHINE_TOKEN_PREFIX, machineToken, MISSION_TOKEN_PREFIX, missionToken } from "@nd-factory/contracts/tokens";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import {
  CognitoJwtInvalidClientIdError,
  CognitoJwtInvalidTokenUseError,
  FetchError,
  JwksNotAvailableInCacheError,
  JwksValidationError,
  JwkValidationError,
  JwtBaseError,
  JwtExpiredError,
  JwtInvalidIssuerError,
  JwtInvalidSignatureError,
  JwtNotBeforeError,
  KidNotFoundInJwksError,
  ParameterValidationError,
  WaitPeriodNotYetEndedJwkError,
} from "aws-jwt-verify/error";
import { SimpleFetcher, type Fetcher } from "aws-jwt-verify/https";
import { SimpleJwksCache } from "aws-jwt-verify/jwk";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// token の照らしの部品。authenticate だけが使う。token とその要約値・秘密の部分を戻り値の外へ運ばない（ログにも出さない）

// 照らしに外れた内訳。ログにだけ出し、応答は理由によらず同じ 401 にする
export type TokenFault = "shape" | "signature" | "expired" | "revoked" | "endpoint" | "unknown_principal" | "state";

export type CheckResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: "unauthorized"; readonly fault: TokenFault } | { readonly ok: false; readonly reason: "unavailable"; readonly cause: string };

export function unauthorized(fault: TokenFault): { readonly ok: false; readonly reason: "unauthorized"; readonly fault: TokenFault } {
  return { ok: false, reason: "unauthorized", fault };
}

// 3 つの部分の JWT の形（base64url の 3 つを . で区切る）
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function isJwtShape(token: string): boolean {
  return JWT_SHAPE.test(token);
}

// 不透明な token（委任・登録・ミッションの証明）。形の正本の形に合えば、頭の後の 2 つの ID と秘密の部分を返す
export type OpaqueToken = { readonly first: string; readonly second: string; readonly secret: string };

function splitOpaque(token: string, head: string): OpaqueToken | null {
  const [first, second, secret] = token.slice(head.length).split(".");
  if (first === undefined || second === undefined || secret === undefined) return null;
  return { first, second, secret };
}

export function parseDelegationToken(token: string): OpaqueToken | null {
  return delegationToken.safeParse(token).success ? splitOpaque(token, DELEGATION_TOKEN_PREFIX) : null;
}

export function parseMachineToken(token: string): OpaqueToken | null {
  return machineToken.safeParse(token).success ? splitOpaque(token, MACHINE_TOKEN_PREFIX) : null;
}

export function parseMissionToken(token: string): OpaqueToken | null {
  return missionToken.safeParse(token).success ? splitOpaque(token, MISSION_TOKEN_PREFIX) : null;
}

// SHA-256 の 16 進（64 字）の形
const SHA256_HEX = /^[0-9a-f]{64}$/;

// 秘密の部分の SHA-256 を、控えた要約と一定時間で比べる。控えの形が違えば合わないとする
export function secretMatches(secret: string, expectedSha256Hex: string): boolean {
  if (!SHA256_HEX.test(expectedSha256Hex)) return false;
  const actual = createHash("sha256").update(secret, "utf8").digest();
  return timingSafeEqual(actual, Buffer.from(expectedSha256Hex, "hex"));
}

// GitHub の Webhook の署名（X-Hub-Signature-256: sha256=<16 進>）を、本文の HMAC-SHA256 と一定時間で比べる
const GITHUB_SIGNATURE = /^sha256=([0-9a-f]{64})$/;

// 本文はバイト列のまま受ける。文字列に直すと不正な UTF-8 が置換文字に化け、正当な署名でも合わなくなる
export function webhookSignatureMatches(rawBody: Uint8Array, secret: string, signature: string | null): boolean {
  const matched = signature === null ? null : GITHUB_SIGNATURE.exec(signature);
  const hex = matched?.[1];
  if (hex === undefined) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(hex, "hex"));
}

function decodeSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Cognito の access token の照らし。aws-jwt-verify の Cognito の検証で、署名（kid の公開鍵）・発行元・client_id・token_use を照らす。
// 期限（exp。必須）と nbf は、ほかの token と同じく authenticate の注入した時計（nowMs）だけで照らす。aws-jwt-verify は exp・nbf を
// 実時刻（Date.now）で照らし、時計を受けないため、その照らしは graceSeconds を無限にして止める（ほかの照らしには graceSeconds が効かない）。
// 公開鍵の控えは組み込みの SimpleJwksCache と SimplePenaltyBox を既定のまま使い、取り手 SimpleFetcher には方針 http-idp-keys の
// responseTimeout だけを渡す（決定 17。全体の設計の決定 48）。控えは実行環境ごとに 1 つで、起点が 1 回だけ作る。
// expiredGraceMs は exp を過ぎた token を受ける長さ（exp から数える）。authenticate が sessions.delete にだけ渡し、ほかは 0（exp を過ぎれば断つ）
export type CognitoConfig = { readonly userPoolId: string; readonly clientId: string };

// sub は Cognito の利用者の ID、username は Cognito の利用者の名前（IdP の主体を引く AdminGetUser に渡す）、
// authTime は利用者が IdP でサインインした時刻（auth_time。refresh token で取り直しても変わらない）のエポックの秒。
// originJti は 1 回のサインインのセッションの識別子（origin_jti。refresh token で取り直しても変わらず、別のサインインでは別の値）。
// アプリのクライアントの token の取り消しを有効にした利用者プールが載せる。ログインをつなぐ流れを始めたセッションに結ぶのに使う
export type CognitoClaims = { readonly sub: string; readonly username: string; readonly authTime: number; readonly originJti: string };

export type CognitoCheck = (token: string, nowMs: number, expiredGraceMs: number) => Promise<CheckResult<CognitoClaims>>;

export type CognitoCheckOptions = {
  // テストだけが差し替える（本番は SimpleFetcher のまま）
  readonly fetcher?: Fetcher;
};

const IDP_KEYS_POLICY = RETRY_POLICIES["http-idp-keys"];

// 公開鍵を取れない・取った鍵の集まりが読めない・設定の誤りは依存先の失敗（503）。ほかの照らしの外れは 401
function isUnavailable(error: unknown): boolean {
  if (!(error instanceof JwtBaseError)) return true;
  return error instanceof FetchError || error instanceof JwksValidationError || error instanceof JwkValidationError || error instanceof JwksNotAvailableInCacheError || error instanceof ParameterValidationError;
}

// aws-jwt-verify の誤りの型は name を持たないため、型で分ける
function faultOf(error: unknown): TokenFault {
  if (error instanceof JwtExpiredError || error instanceof JwtNotBeforeError) return "expired";
  if (error instanceof JwtInvalidSignatureError || error instanceof KidNotFoundInJwksError || error instanceof WaitPeriodNotYetEndedJwkError) return "signature";
  if (error instanceof CognitoJwtInvalidTokenUseError || error instanceof CognitoJwtInvalidClientIdError || error instanceof JwtInvalidIssuerError) return "endpoint";
  return "shape";
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : "unknown";
}

// 利用者のプールの発行元（地域の形と全体の形。aws-jwt-verify が両方を受ける）。
// aws-jwt-verify は設定に無い発行元の token を設定の誤り（ParameterValidationError）として投げるため、渡す前に照らして 401 にする
function issuersOf(userPoolId: string): readonly string[] {
  const region = userPoolId.split("_")[0] ?? "";
  return [`https://cognito-idp.${region}.amazonaws.com/${userPoolId}`, `https://issuer-cognito-idp.${region}.amazonaws.com/${userPoolId}`];
}

function issuerOf(token: string): unknown {
  if (!isJwtShape(token)) return undefined;
  const payload = decodeSegment(token.split(".")[1] ?? "");
  return isRecord(payload) ? payload["iss"] : undefined;
}

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isFilledText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

// 使える期間（exp と nbf）の外れ。期間の中なら null
function periodFault(payload: Readonly<Record<string, unknown>>, nowMs: number, expiredGraceMs: number): TokenFault | null {
  const { exp, nbf } = payload;
  // aws-jwt-verify は exp が無ければ期限を照らさないため、有限の数の exp を必須にする
  if (!isFiniteNumber(exp)) return "shape";
  if (exp * 1000 + expiredGraceMs <= nowMs) return "expired";
  if (nbf === undefined) return null;
  if (!isFiniteNumber(nbf)) return "shape";
  return nbf * 1000 > nowMs ? "expired" : null;
}

// 署名を確かめた token の中身から、使う項目を取り出す
function claimsOf(payload: Readonly<Record<string, unknown>>, nowMs: number, expiredGraceMs: number): CheckResult<CognitoClaims> {
  // username と auth_time は、結び直す前の token を断つ照らし（authenticate）と、結ぶときの新しさの照らしに使うため必須にする。
  // origin_jti は、つなぐ流れを始めたセッションに結ぶためのセッションの識別子で、必須にする
  const { sub, username, auth_time: authTime, origin_jti: originJti } = payload;
  if (!isFilledText(sub)) return unauthorized("shape");
  const fault = periodFault(payload, nowMs, expiredGraceMs);
  if (fault !== null) return unauthorized(fault);
  if (!isFilledText(username) || !isFiniteNumber(authTime) || !isFilledText(originJti)) return unauthorized("shape");
  return { ok: true, value: { sub, username, authTime, originJti } };
}

export function createCognitoCheck(config: CognitoConfig, options: CognitoCheckOptions = {}): CognitoCheck {
  const issuers = issuersOf(config.userPoolId);
  const fetcher = options.fetcher ?? new SimpleFetcher({ defaultRequestOptions: { responseTimeout: IDP_KEYS_POLICY.response_timeout_ms } });
  const verifier = CognitoJwtVerifier.create(
    { userPoolId: config.userPoolId, tokenUse: "access", clientId: config.clientId, graceSeconds: Number.POSITIVE_INFINITY },
    { jwksCache: new SimpleJwksCache({ fetcher }) },
  );
  return async (token, nowMs, expiredGraceMs) => {
    const iss = issuerOf(token);
    if (typeof iss !== "string") return unauthorized("shape");
    if (!issuers.includes(iss)) return unauthorized("endpoint");
    try {
      return claimsOf(await verifier.verify(token), nowMs, expiredGraceMs);
    } catch (error) {
      if (isUnavailable(error)) return { ok: false, reason: "unavailable", cause: causeOf(error) };
      return unauthorized(faultOf(error));
    }
  };
}
