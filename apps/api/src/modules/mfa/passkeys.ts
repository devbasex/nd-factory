import { mfaMethodKey, type MfaMethodRow } from "@nd-factory/contracts/rows/mfa";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import { type AuthenticationResponseJSON, generateAuthenticationOptions, generateRegistrationOptions, type RegistrationResponseJSON, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { load } from "../projects/rows.ts";
import { openChallenge } from "./challenges.ts";
import { answerRefused } from "./events.ts";
import { methodsOf } from "./method-rows.ts";
import { signInOf } from "./sign-in-rows.ts";

// パスキーの登録と確かめ（docs/nd-factory/mfa.md の「手段」）。検証は部品 @simplewebauthn/server に任せる。
// 端末の持ち主の確かめ（指紋・顔・PIN）を必ず求め、端末の製造元の証明は求めない

type Credential = MfaMethodRow["credential"];
type Passkey = Extract<Credential, { kind: "passkey" }>;
type Refused = { readonly ok: false; readonly output: HandlerOutput };
type Answer = { readonly challenge_id: string; readonly response_json: string };

type PasskeyDeps = { readonly webOrigin: string; readonly log: Logger };

/** 応答の JSON。読めなければ null。中の形は部品が確かめる */
function parsedAnswer(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export type Passkeys = ReturnType<typeof createPasskeys>;

export function createPasskeys({ webOrigin, log }: PasskeyDeps) {
  // フロントの URL。書いていない設置では、使う時に投げて 503 で断る
  const site = () => new URL(webOrigin);

  /** 前の URL で登録したパスキーは、今のホスト名では使えない */
  const isUsable = (credential: Credential): boolean => credential.kind !== "passkey" || credential.host === site().hostname;

  const usablePasskeys = (methods: readonly MfaMethodRow[]) => methods.flatMap(({ method_id, credential }) => (credential.kind === "passkey" && isUsable(credential) ? [{ method_id, credential }] : []));

  const idsOf = (methods: readonly MfaMethodRow[]) => usablePasskeys(methods).map(({ credential }) => ({ id: credential.credential_id }));

  /** 応答を部品に渡す。応答と問いが混ざりうるので、部品の誤りの文はログに出さない */
  async function verified<T extends { readonly verified: boolean }>(verify: () => Promise<T>): Promise<T | null> {
    try {
      const result = await verify();
      return result.verified ? result : null;
    } catch (error) {
      log.warn("パスキーの応答を断った", { error: errorNameOf(error) });
      return null;
    }
  }

  /** 本人の登録済みのパスキーで、その問いに署名した応答か。違えば null。write は、署名の回数を書く件 */
  async function checkResponse(ctx: HandlerContext, responseJson: string, challenge: string): Promise<{ readonly methodId: Id<"mfa">; readonly write: TransactItem } | null> {
    const { userId } = signInOf(ctx);
    const response = parsedAnswer(responseJson) as AuthenticationResponseJSON | null;
    const methods = usablePasskeys((await methodsOf(ctx.db, userId)).map(({ row }) => row));
    const method = methods.find(({ credential }) => credential.credential_id === response?.id);
    if (response === null || method === undefined) return null;
    const { credential_id, public_key, sign_count } = method.credential;
    const { origin, hostname } = site();
    const passed = await verified(async () =>
      verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: hostname,
        credential: { id: credential_id, publicKey: new Uint8Array(Buffer.from(public_key, "base64url")), counter: sign_count },
        requireUserVerification: true,
      }),
    );
    if (passed === null) return null;
    const methodId = method.method_id as Id<"mfa">;
    const signCount = passed.authenticationInfo.newCounter;
    return {
      methodId,
      write: { table: "users", op: "update", key: mfaMethodKey({ user_id: userId, method_id: methodId }), update: [{ kind: "set", path: "credential.sign_count", value: signCount }, { kind: "increment", path: "version", by: 1 }], condition: cond.exists("pk"), onConflict: "state_mismatch" },
    };
  }

  return {
    isUsable,
    checkResponse,

    hasUsable: (methods: readonly MfaMethodRow[]): boolean => usablePasskeys(methods).length > 0,

    async registrationOptions(ctx: HandlerContext, methods: readonly MfaMethodRow[]) {
      const { userId } = signInOf(ctx);
      const user = await load(ctx.db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
      return generateRegistrationOptions({
        rpName: "nd-factory",
        rpID: site().hostname,
        userName: user?.row.display_name || "nd-factory",
        userID: new TextEncoder().encode(userId),
        attestationType: "none",
        excludeCredentials: idsOf(methods),
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      });
    },

    /** 今のホスト名で使えるパスキーだけを選択肢にする。1 つも無ければ null。challenge（32 バイトの base64url）を省けば、新しい問いを作る */
    async confirmationOptions(methods: readonly MfaMethodRow[], challenge?: string) {
      const allowCredentials = idsOf(methods);
      const fixed = challenge === undefined ? {} : { challenge: new Uint8Array(Buffer.from(challenge, "base64url")) };
      return allowCredentials.length === 0 ? null : generateAuthenticationOptions({ rpID: site().hostname, allowCredentials, userVerification: "required", ...fixed });
    },

    /** 新しいパスキーの応答を確かめる */
    async checkNew(ctx: HandlerContext, item: Answer, methods: readonly MfaMethodRow[]): Promise<{ readonly ok: true; readonly credential: Passkey; readonly spend: TransactItem } | Refused> {
      const challenge = await openChallenge(ctx, item.challenge_id, "register_passkey");
      if (challenge === null) return { ok: false, output: answerRefused() };
      const { origin, hostname } = site();
      const response = parsedAnswer(item.response_json) as RegistrationResponseJSON | null;
      const result = response === null ? null : await verified(async () =>
        verifyRegistrationResponse({ response, expectedChallenge: challenge.use.challenge, expectedOrigin: origin, expectedRPID: hostname, requireUserVerification: true }),
      );
      const added = result?.registrationInfo?.credential;
      // 登録済みの鍵は、もう 1 つの手段にしない
      if (added === undefined || idsOf(methods).some(({ id }) => id === added.id)) return { ok: false, output: answerRefused([challenge.spend]) };
      return { ok: true, spend: challenge.spend, credential: { kind: "passkey", credential_id: added.id, public_key: Buffer.from(added.publicKey).toString("base64url"), sign_count: added.counter, host: hostname } };
    },

    /** 登録済みのパスキーの応答を確かめる。認証アプリの確かめ役（totp.ts の checkRegistered）と同じ形で返す */
    async checkRegistered(ctx: HandlerContext, item: Answer): Promise<{ readonly ok: true; readonly methodId: Id<"mfa">; readonly writes: readonly TransactItem[] } | Refused> {
      const challenge = await openChallenge(ctx, item.challenge_id, "confirm_passkey");
      if (challenge === null) return { ok: false, output: answerRefused() };
      const signed = await checkResponse(ctx, item.response_json, challenge.use.challenge);
      return signed === null ? { ok: false, output: answerRefused([challenge.spend]) } : { ok: true, methodId: signed.methodId, writes: [challenge.spend, signed.write] };
    },
  };
}
