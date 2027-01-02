import { readRow } from "@nd-factory/contracts/row-codec";
import { cognitoSubjectCodec, sessionRevocationCodec } from "@nd-factory/contracts/rows/users";
import type { AuthReaders, CognitoAdmin, CognitoBinding, SessionRevocation } from "@nd-factory/core/auth";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";

// 認証が読む 3 つの読み手（詳細設計「利用者のモジュール」の createAuthReaders）。
// 表の読みはどれも強い整合で、読めない行（形が合わない・表に届かない）は投げる（authenticate が unavailable にする）

// Cognito での IdP の名前（IDP_NAMES）。属性 identities の IdP の名前を google か github へ当てる
export type IdpNames = Readonly<Record<"google" | "github", string>>;

function bindingOf(raw: StoredRow): CognitoBinding {
  const read = readRow(cognitoSubjectCodec, raw);
  if (!read.ok) throw new Error(`対応の行の形が合わない: ${read.reason}`);
  return { userId: read.row.user_id as Id<"usr">, boundAuthTime: read.row.bound_auth_time };
}

function revocationOf(raw: StoredRow): SessionRevocation {
  const read = readRow(sessionRevocationCodec, raw);
  if (!read.ok) throw new Error(`セッションの取り消しの行の形が合わない: ${read.reason}`);
  return { revokedAt: read.row.revoked_at };
}

export function createAuthReaders(db: Db, cognito: CognitoAdmin, idps: IdpNames): Pick<AuthReaders, "userOfSubject" | "loginState" | "cognitoIdentity"> {
  return {
    async userOfSubject(cognitoSub) {
      const raw = await db.get("users", { pk: `COGNITO#${cognitoSub}`, sk: "COGNITO" }, true);
      return raw === null ? null : bindingOf(raw);
    },

    // この区切りには、対応の行・その人の取り消しの行・追加認証の行（CONFIRMED#・MFA_RECOVERY#・MFA_PHONE_REQUEST#。rows/mfa.ts）がある。追加認証の行は、ここでは中身を見ず、判定にも使わない
    async loginState(cognitoSub, sessionId) {
      let [binding, revocation, startKey]: [CognitoBinding | null, SessionRevocation | null, StoredRow | null] = [null, null, null];
      do {
        const page = await db.query("users", { partition: { column: "pk", value: `COGNITO#${cognitoSub}` } }, { consistent: true, startKey });
        for (const raw of page.items) {
          if (raw["sk"] === "COGNITO") binding = bindingOf(raw);
          if (raw["sk"] === `REVOKED#${sessionId}`) revocation = revocationOf(raw);
        }
        startKey = page.lastKey;
      } while (startKey !== null);
      return { binding, revocation };
    },

    async cognitoIdentity(username) {
      const user = await cognito.getUser(username);
      if (user === null || user.identities.length !== 1) return null;
      const identity = user.identities[0];
      if (identity === undefined) return null;
      const idp = (["google", "github"] as const).find((name) => idps[name] === identity.providerName);
      if (idp === undefined) return null;
      return {
        cognitoSub: user.sub,
        idp,
        subject: identity.userId,
        email: user.email,
        emailVerified: user.emailVerified,
        ...(user.hostedDomain === undefined ? {} : { hostedDomain: user.hostedDomain }),
      };
    },
  };
}
