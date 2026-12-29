import {
  calculateJwkThumbprint,
  compactVerify,
  EmbeddedJWK,
  type JWK,
} from "jose";
import type { Clock } from "../clock.ts";
import type { Logger } from "../log.ts";

// DPoP の部品（#399 の設計書の決定 2）。nd ランタイムが proof を作り、API が手元のマシンの要求を照合する。
// 照合は docs/nd-factory/detail/machine-security.md の「要求の検証の判定」の表の行を上から順に当て、最初に当たった行で扱いを決める。
// 応答の署名は response-signature.ts が持つ。最後に検証できたハートビートの nonce の行は当てない（#7 が足す）。
// 端末キーの値は受けない。proof の署名は引数の署名器に任せる（決定 9）。nd ランタイムでも動くよう node: の組み込みを読まず、
// 要約値は WebCrypto で作る。token・proof・要約値・nonce をログと戻り値の理由に出さない

// 600 秒以内に受けた proof の jti を記す数の上限（machines.md の決定 201・machine-security.md の「要求の検証の判定」）
export const DPOP_JTI_LIMIT = 450;
// jti を覚えておく長さ（machine-security.md の決定 163）
export const DPOP_JTI_WINDOW_MS = 600_000;
// iat の許すずれ（秒。前後とも、ちょうどは通す）
export const DPOP_IAT_SKEW_SECONDS = 300;
// 照合の途中で止める書き込みが条件に外れたとき、読み直して判定し直す回数の上限
const SUSPEND_ATTEMPTS = 3;
// ES256 の JWS の署名（r と s を並べた形）の長さ
const ES256_SIGNATURE_BYTES = 64;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

// --- proof を作る ---

export type ProofInput = {
  // 端末キーの公開鍵（P-256。kty・crv・x・y だけを使う）
  readonly jwk: JWK;
  readonly htm: string;
  readonly htu: string;
  // UNIX の秒
  readonly iat: number;
  readonly jti: string;
  // Bearer で送る登録の token（ath の元）
  readonly accessToken: string;
  // 送る本文のバイト列（bdh の元。$connect では空）
  readonly body: Uint8Array;
  // 要求の nonce のヘッダと同じ値（rqn）
  readonly requestNonce: string;
  // 直前に受けたサーバーの nonce。持たなければ入れない
  readonly nonce?: string | undefined;
};

// バイト列を受けて ES256 の署名を JWS の形（64 バイト）で返す関数。保管庫の形からの変換は署名器の側が持つ
export type DpopSigner = (data: Uint8Array) => Promise<Uint8Array>;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function jsonSegment(value: unknown): string {
  return base64url(encoder.encode(JSON.stringify(value)));
}

function publicJwk(jwk: JWK): JWK {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

// 本文のバイト列の SHA-256 を base64url で返す（bdh と ath の計算）
export async function bodyDigest(body: Uint8Array): Promise<string> {
  return base64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", body as Uint8Array<ArrayBuffer>),
    ),
  );
}

// 署名したキーの公開鍵をヘッダに持つ ES256 の JWS（compact の形）を作る
export async function signJws(
  typ: string,
  jwk: JWK,
  payload: Readonly<Record<string, unknown>>,
  sign: DpopSigner,
): Promise<string> {
  const header = { typ, alg: "ES256", jwk: publicJwk(jwk) };
  const signingInput = `${jsonSegment(header)}.${jsonSegment(payload)}`;
  const signature = await sign(encoder.encode(signingInput));
  if (
    !(signature instanceof Uint8Array) ||
    signature.length !== ES256_SIGNATURE_BYTES
  ) {
    throw new Error(`署名器が ${ES256_SIGNATURE_BYTES} バイトの署名を返さない`);
  }
  return `${signingInput}.${base64url(signature)}`;
}

/** ECDSA の DER の署名（SEQUENCE { INTEGER r, INTEGER s }）を r と s を 32 バイトずつ並べた 64 バイトに直す */
export function derToRaw(der: Uint8Array): Uint8Array {
  let pos = 0;
  const byte = (): number => {
    const value = der[pos];
    if (value === undefined) throw new Error("署名の DER が短すぎます");
    pos += 1;
    return value;
  };
  const length = (): number => {
    const first = byte();
    if (first < 0x80) return first;
    if (first === 0x81) return byte();
    throw new Error("署名の DER の長さの形が違います");
  };
  if (byte() !== 0x30) throw new Error("署名の DER が SEQUENCE で始まりません");
  if (length() !== der.length - pos) throw new Error("署名の DER の長さが合いません");
  const integer = (): Uint8Array => {
    if (byte() !== 0x02) throw new Error("署名の DER の整数の印が違います");
    const size = length();
    if (size === 0 || pos + size > der.length) throw new Error("署名の DER の整数の長さが合いません");
    let value = der.subarray(pos, pos + size);
    pos += size;
    // 符号の 0 を外し、32 バイトへ左を 0 で詰める
    while (value.length > 1 && value[0] === 0) value = value.subarray(1);
    if (value.length > 32) throw new Error("署名の整数が 32 バイトを超えます");
    const padded = new Uint8Array(32);
    padded.set(value, 32 - value.length);
    return padded;
  };
  const r = integer();
  const s = integer();
  if (pos !== der.length) throw new Error("署名の DER の後ろに余りがあります");
  const raw = new Uint8Array(64);
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

export async function createDpopProof(
  input: ProofInput,
  sign: DpopSigner,
): Promise<string> {
  const payload = {
    htm: input.htm,
    htu: input.htu,
    iat: input.iat,
    jti: input.jti,
    ath: await bodyDigest(encoder.encode(input.accessToken)),
    bdh: await bodyDigest(input.body),
    rqn: input.requestNonce,
    ...(input.nonce === undefined ? {} : { nonce: input.nonce }),
  };
  return signJws("dpop+jwt", input.jwk, payload, sign);
}

// --- 要求を照合する ---

export type DpopRequest = {
  // Authorization: Bearer の値（登録の token）
  readonly token: string;
  // DPoP のヘッダの値。無ければ null
  readonly proof: string | null;
  readonly method: string;
  // 受けた要求の URL（WebSocket の $connect では WebSocket API の URL）
  readonly url: string;
  // 受けたままの本文のバイト列（JSON に読む前。$connect では空）
  readonly body: Uint8Array;
  // 要求の nonce のヘッダの値。無ければ null
  readonly requestNonce: string | null;
  // 登録待ちのマシンの最初のハートビートの本文が持つ公開鍵
  readonly registrationJwk?: JWK | undefined;
};

// 判定に使うマシンの状態。pending は登録待ち
export type DpopMachineState =
  "pending" | "online" | "offline" | "suspended" | "deleted";

export type DpopSubject = {
  readonly state: DpopMachineState;
  // 登録の token の期限（最後のハートビートから 90 日）。登録待ちは null
  readonly tokenExpiresAtMs: number | null;
  // 登録したキーのフィンガープリント（RFC 7638。登録待ちは発行で記したフィンガープリント）
  readonly jkt: string;
  // 登録の token の秘密の部分の SHA-256（16 進）の組。退いた値は新しい順
  readonly tokens: {
    readonly current: string | null;
    readonly unused: string | null;
    readonly retired: readonly string[];
  };
  // 今のサーバーの nonce。登録待ちは null
  readonly serverNonce: string | null;
  // 600 秒以内に受けた proof の数
  readonly recentCount: number;
};

export type DpopRejectReason =
  | "unauthorized"
  | "machine_deleted"
  | "machine_suspended"
  | "dpop_invalid"
  | "dpop_replayed"
  | "use_dpop_nonce";

// 持ち主への通知の間引き方。once_per_hour は同じマシンで 1 時間に 1 回まで、over_10_per_hour は 1 時間に 10 回を超えたら、always は毎回
export type DpopNotifyThrottle =
  "once_per_hour" | "over_10_per_hour" | "always";
export type DpopNotice = {
  readonly row: number;
  readonly reason: DpopRejectReason;
  readonly throttle: DpopNotifyThrottle;
};

export type DpopPort = {
  // token の頭が示すマシンの行を強整合で読む。行が無いか token の形が読めなければ null
  load(token: string): Promise<DpopSubject | null>;
  // 600 秒以内に同じ jti の proof を受けたか。load が返した subject を読んだ後に受けた分は、呼び手の条件付きの書き込みが断る
  isReplayed(subject: DpopSubject, jti: string): Promise<boolean>;
  // マシンを止める（読んだときの行のままを条件にした書き込み）。条件に外れたら conflict
  suspend(
    subject: DpopSubject,
    reason: "token_reused",
  ): Promise<"done" | "conflict">;
  // マシンの持ち主へ通知する。間引きは受ける側が行う
  notify(subject: DpopSubject, notice: DpopNotice): Promise<void>;
};

export type DpopOptions = {
  readonly clock: Clock;
  readonly jtiLimit?: number;
  readonly log?: Logger;
};

export type DpopTokenUse = "current" | "unused";

export type DpopVerdict =
  | {
      readonly ok: true;
      readonly subject: DpopSubject;
      // 呼ぶ側が、その要求の書き込みと同じ条件付きの書き込みで書く値
      readonly accept: {
        readonly jti: string;
        readonly iat: number;
        readonly nextServerNonce: string;
        readonly tokenUse: DpopTokenUse;
      };
    }
  | {
      readonly ok: false;
      readonly status: 401;
      readonly reason: DpopRejectReason;
      readonly row: number;
      // 8 の行の本文の理由
      readonly detail?: "clock_skew";
      // 10 の行で応答の保護ヘッダに入れる今のサーバーの nonce
      readonly nonce?: string;
      // 11・12 の行でマシンを止めたとき
      readonly suspend?: true;
    };

type Reject = Extract<DpopVerdict, { ok: false }>;

// 行ごとの通知の間引き方。null は通知しない（machine-security.md の表の「通知」の列）
const ROW_NOTICE: Readonly<Record<number, DpopNotifyThrottle | null>> = {
  1: null,
  2: null,
  3: "once_per_hour",
  4: "once_per_hour",
  5: "over_10_per_hour",
  6: "over_10_per_hour",
  7: "over_10_per_hour",
  8: null,
  9: "always",
  10: "over_10_per_hour",
  11: "always",
  12: "always",
};

type TokenClass = DpopTokenUse | "retired" | "unknown";

type ProofView = {
  // proof のヘッダの JWK のフィンガープリント。読めなければ null
  readonly jkt: string | null;
  readonly jwk: JWK | null;
};

type Claims = {
  readonly htm: string;
  readonly htu: string;
  readonly iat: number;
  readonly jti: string;
  readonly ath: string;
  readonly bdh: string | null;
  readonly rqn: string | null;
  readonly nonce: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeJson(segment: string): unknown {
  try {
    const binary = atob(segment.replace(/-/g, "+").replace(/_/g, "/"));
    return JSON.parse(
      decoder.decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))),
    );
  } catch {
    return null;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(text)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

// 長さの同じ 16 進の文字列を、途中で抜けずに比べる
function constantEquals(a: string, b: string | null): boolean {
  if (b === null || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1)
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function classifyToken(
  secret: string,
  tokens: DpopSubject["tokens"],
): Promise<TokenClass> {
  const digest = await sha256Hex(secret);
  // どの候補にも当てて比べ、どれに合ったかで時間が変わらないようにする
  const current = constantEquals(digest, tokens.current);
  const unused = constantEquals(digest, tokens.unused);
  const retired = tokens.retired
    .map((value) => constantEquals(digest, value))
    .some(Boolean);
  if (current) return "current";
  if (unused) return "unused";
  return retired ? "retired" : "unknown";
}

async function viewProof(proof: string | null): Promise<ProofView> {
  if (proof === null) return { jkt: null, jwk: null };
  const header = decodeJson(proof.split(".")[0] ?? "");
  const jwk =
    isRecord(header) && isRecord(header["jwk"]) ? (header["jwk"] as JWK) : null;
  if (jwk === null) return { jkt: null, jwk: null };
  try {
    return { jkt: await calculateJwkThumbprint(jwk, "sha256"), jwk };
  } catch {
    return { jkt: null, jwk: null };
  }
}

async function thumbprintOf(jwk: JWK | undefined): Promise<string | null> {
  if (jwk === undefined) return null;
  try {
    return await calculateJwkThumbprint(jwk, "sha256");
  } catch {
    return null;
  }
}

const optionalString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

// 署名を検証し、ペイロードの主張を読む。形が壊れているか署名を検証できなければ null（5 の行）
async function verifiedClaims(proof: string): Promise<Claims | null> {
  let payload: unknown;
  try {
    const result = await compactVerify(proof, EmbeddedJWK, {
      algorithms: ["ES256"],
    });
    if (result.protectedHeader.typ !== "dpop+jwt") return null;
    payload = JSON.parse(decoder.decode(result.payload));
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const { htm, htu, iat, jti, ath } = payload;
  if (
    typeof htm !== "string" ||
    typeof htu !== "string" ||
    typeof jti !== "string" ||
    typeof ath !== "string"
  )
    return null;
  if (typeof iat !== "number" || !Number.isFinite(iat) || jti.length === 0)
    return null;
  return {
    htm,
    htu,
    iat,
    jti,
    ath,
    bdh: optionalString(payload["bdh"]),
    rqn: optionalString(payload["rqn"]),
    nonce: optionalString(payload["nonce"]),
  };
}

// htu は問い合わせと断片を除いて比べる（RFC 9449 の §4.3）
function withoutQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

function sameJwk(a: JWK, b: JWK): boolean {
  return a.kty === b.kty && a.crv === b.crv && a.x === b.x && a.y === b.y;
}

function newServerNonce(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

type Judged =
  | {
      readonly kind: "reject";
      readonly verdict: Reject;
      readonly subject: DpopSubject | null;
    }
  | {
      readonly kind: "suspend";
      readonly row: 11 | 12;
      readonly subject: DpopSubject;
    }
  | {
      readonly kind: "accept";
      readonly verdict: Extract<DpopVerdict, { ok: true }>;
    };

function reject(
  row: number,
  reason: DpopRejectReason,
  subject: DpopSubject | null,
  extra: { detail?: "clock_skew"; nonce?: string } = {},
): Judged {
  return {
    kind: "reject",
    verdict: { ok: false, status: 401, reason, row, ...extra },
    subject,
  };
}

// 2 の行: 登録解除・止めた・期限の後なら理由を、どれでもなければ null を返す
function goneReason(
  subject: DpopSubject,
  nowMs: number,
): DpopRejectReason | null {
  if (subject.state === "suspended") return "machine_suspended";
  if (
    subject.state === "deleted" ||
    (subject.tokenExpiresAtMs !== null && subject.tokenExpiresAtMs <= nowMs)
  )
    return "machine_deleted";
  return null;
}

// 4 の行の登録待ちの照合: 本文の公開鍵とヘッダの JWK が同じで、記したフィンガープリントと合うか
async function registrationMatches(
  req: DpopRequest,
  subject: DpopSubject,
  jwk: JWK,
): Promise<boolean> {
  const bodyKey = await thumbprintOf(req.registrationJwk);
  return (
    req.registrationJwk !== undefined &&
    bodyKey !== null &&
    constantEquals(bodyKey, subject.jkt) &&
    sameJwk(req.registrationJwk, jwk)
  );
}

// 7 の行: htm・htu・bdh・rqn が要求と合うか
function boundToRequest(
  claims: Claims,
  req: DpopRequest,
  bodyHash: string,
): boolean {
  return (
    claims.htm === req.method &&
    withoutQuery(claims.htu) === withoutQuery(req.url) &&
    claims.bdh === bodyHash &&
    claims.rqn !== null &&
    req.requestNonce !== null &&
    claims.rqn === req.requestNonce
  );
}

// 10 の行: proof の nonce が今のサーバーの nonce と合うか
function serverNonceMatches(claims: Claims, subject: DpopSubject): boolean {
  return (
    claims.nonce !== null &&
    subject.serverNonce !== null &&
    claims.nonce === subject.serverNonce
  );
}

// 1〜13 の行を上から当てる。止める行は書かずに suspend で返す
async function judge(
  req: DpopRequest,
  subject: DpopSubject | null,
  secret: string,
  view: ProofView,
  port: Pick<DpopPort, "isReplayed">,
  options: DpopOptions,
): Promise<Judged> {
  const nowMs = options.clock.epochMs();
  if (subject === null) return reject(1, "unauthorized", null);
  const tokenClass = await classifyToken(secret, subject.tokens);
  const registeredKey =
    view.jkt !== null && constantEquals(view.jkt, subject.jkt);
  // 1: 組に無い値で、登録したキーの proof が付いていない
  if (tokenClass === "unknown" && !registeredKey)
    return reject(1, "unauthorized", subject);
  const pending = subject.state === "pending";
  // 2: 登録解除・止めた・期限の後
  const gone = pending ? null : goneReason(subject, nowMs);
  if (gone !== null) return reject(2, gone, subject);
  // 3: proof が無い
  if (req.proof === null) return reject(3, "dpop_invalid", subject);
  // 4: proof のキーが登録したキーと違う。登録待ちは本文の公開鍵とヘッダの JWK が同じで、記したフィンガープリントと合うことも照らす
  if (!registeredKey || view.jwk === null)
    return reject(4, "dpop_invalid", subject);
  if (pending && !(await registrationMatches(req, subject, view.jwk)))
    return reject(4, "dpop_invalid", subject);
  // 5: 形が壊れているか署名を検証できない
  const claims = await verifiedClaims(req.proof);
  if (claims === null) return reject(5, "dpop_invalid", subject);
  const rejected = await claimsReject(req, subject, claims, {
    pending,
    nowMs,
    isReplayed: () => port.isReplayed(subject, claims.jti),
  });
  if (rejected !== null) return rejected;
  return settle(subject, claims, tokenClass, options);
}

// 6〜10 の行: 署名を検証した主張を要求と照らす。どれにも当たらなければ null
async function claimsReject(
  req: DpopRequest,
  subject: DpopSubject,
  claims: Claims,
  at: {
    readonly pending: boolean;
    readonly nowMs: number;
    readonly isReplayed: () => Promise<boolean>;
  },
): Promise<Judged | null> {
  // 6: ath が送った token と合わない
  if (claims.ath !== (await bodyDigest(encoder.encode(req.token))))
    return reject(6, "dpop_invalid", subject);
  // 7: htm・htu・bdh・rqn
  const bodyHash = await bodyDigest(req.body);
  if (!boundToRequest(claims, req, bodyHash))
    return reject(7, "dpop_invalid", subject);
  // 8: iat のずれ
  if (Math.abs(claims.iat - at.nowMs / 1000) > DPOP_IAT_SKEW_SECONDS)
    return reject(8, "dpop_invalid", subject, { detail: "clock_skew" });
  // 9: 600 秒以内に受けた jti と同じ
  if (await at.isReplayed())
    return reject(9, "dpop_replayed", subject);
  // 10: サーバーの nonce（登録待ちは当てない）
  if (!at.pending && !serverNonceMatches(claims, subject)) {
    return reject(
      10,
      "use_dpop_nonce",
      subject,
      subject.serverNonce === null ? {} : { nonce: subject.serverNonce },
    );
  }
  return null;
}

// 11〜13 の行: 正しい proof を、token の値の種類と jti の枠で止めるか通すかに分ける
function settle(
  subject: DpopSubject,
  claims: Claims,
  tokenClass: TokenClass,
  options: DpopOptions,
): Judged {
  // 11: 受ける値で、jti の枠が埋まっている
  if (
    (tokenClass === "current" || tokenClass === "unused") &&
    subject.recentCount >= (options.jtiLimit ?? DPOP_JTI_LIMIT)
  )
    return { kind: "suspend", row: 11, subject };
  // 12: 退いた値か組に無い値を、登録したキーの正しい proof で出した
  if (tokenClass === "retired" || tokenClass === "unknown")
    return { kind: "suspend", row: 12, subject };
  // 13: 通る
  return {
    kind: "accept",
    verdict: {
      ok: true,
      subject,
      accept: {
        jti: claims.jti,
        iat: claims.iat,
        nextServerNonce: newServerNonce(),
        tokenUse: tokenClass,
      },
    },
  };
}

async function notifyOwner(
  port: DpopPort,
  subject: DpopSubject | null,
  verdict: Reject,
  options: DpopOptions,
): Promise<void> {
  const throttle = ROW_NOTICE[verdict.row] ?? null;
  if (subject === null || throttle === null) return;
  try {
    await port.notify(subject, {
      row: verdict.row,
      reason: verdict.reason,
      throttle,
    });
  } catch (error) {
    // 通知を落としても 401 は返す。通知の障害で正規でない要求を通さないため
    options.log?.warn("DPoP の照合の通知を書けない", {
      row: verdict.row,
      reason: verdict.reason,
      // log.ts の errorNameOf は読まない。反映の検査（infra の bundleDeployGuard）が dpop.ts を node: の組み込みだけで束ねるため
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

export async function verifyDpopRequest(
  req: DpopRequest,
  port: DpopPort,
  options: DpopOptions,
): Promise<DpopVerdict> {
  const cut = req.token.lastIndexOf(".");
  const secret = cut === -1 ? "" : req.token.slice(cut + 1);
  if (secret.length === 0)
    return { ok: false, status: 401, reason: "unauthorized", row: 1 };
  const view = await viewProof(req.proof);
  for (let attempt = 0; attempt < SUSPEND_ATTEMPTS; attempt += 1) {
    const subject = await port.load(req.token);
    const judged = await judge(req, subject, secret, view, port, options);
    if (judged.kind === "accept") return judged.verdict;
    if (judged.kind === "reject") {
      await notifyOwner(port, judged.subject, judged.verdict, options);
      return judged.verdict;
    }
    // 11・12: 止める。読んだ後に行が変わっていれば、読み直して 2 の行から判定し直す
    if ((await port.suspend(judged.subject, "token_reused")) === "conflict")
      continue;
    const verdict: Reject = {
      ok: false,
      status: 401,
      reason: "machine_suspended",
      row: judged.row,
      suspend: true,
    };
    await notifyOwner(port, judged.subject, verdict, options);
    return verdict;
  }
  throw new Error("マシンを止める書き込みが条件に外れ続ける");
}

// --- token を持つ前の要求（コマンド 1 つの登録）を照合する ---

export type BoundProofRequest = {
  // Bearer で送った値（登録コード。ath の元）
  readonly bearer: string;
  readonly proof: string | null;
  readonly method: string;
  readonly url: string;
  readonly body: Uint8Array;
  readonly requestNonce: string | null;
  readonly nowMs: number;
};

export type BoundProofVerdict =
  | { readonly ok: true; readonly jkt: string; readonly jwk: JWK }
  | { readonly ok: false; readonly detail?: "clock_skew" };

// 署名・ath・htm・htu・bdh・rqn・iat を見て、署名したキーのフィンガープリントを返す。
// 行を持たないので jti とサーバーの nonce は見ない（登録コードの状態の変化が送り直しを断つ）
export async function verifyBoundProof(req: BoundProofRequest): Promise<BoundProofVerdict> {
  if (req.proof === null || req.bearer.length === 0) return { ok: false };
  const view = await viewProof(req.proof);
  const claims = await verifiedClaims(req.proof);
  if (view.jkt === null || view.jwk === null || claims === null) return { ok: false };
  if (claims.ath !== (await bodyDigest(encoder.encode(req.bearer)))) return { ok: false };
  if (
    claims.htm !== req.method ||
    withoutQuery(claims.htu) !== withoutQuery(req.url) ||
    claims.bdh !== (await bodyDigest(req.body)) ||
    claims.rqn === null ||
    claims.rqn !== req.requestNonce
  )
    return { ok: false };
  if (Math.abs(claims.iat - req.nowMs / 1000) > DPOP_IAT_SKEW_SECONDS) return { ok: false, detail: "clock_skew" };
  return { ok: true, jkt: view.jkt, jwk: view.jwk };
}
