import { readRow } from "@nd-factory/contracts/row-codec";
import { cognitoSubjectCodec, sessionRevocationCodec } from "@nd-factory/contracts/rows/users";
import type { AuthReaders, CognitoAdmin } from "@nd-factory/core/auth";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";

// 認証が読む 3 つの読み手（詳細設計「利用者のモジュール」の createAuthReaders）。
// 表の読みはどれも強い整合で、読めない行（形が合わない・表に届かない）は投げる（authenticate が unavailable にする）

// Cognito での IdP の名前（IDP_NAMES）。属性 identities の IdP の名前を google か github へ当てる
export type IdpNames = Readonly<Record<"google" | "github", string>>;

export function createAuthReaders(db: Db, cognito: CognitoAdmin, idps: IdpNames): Pick<AuthReaders, "userOfSubject" | "sessionRevocation" | "cognitoIdentity"> {
  return {
    async userOfSubject(cognitoSub) {
      const raw = await db.get("users", { pk: `COGNITO#${cognitoSub}`, sk: "COGNITO" }, true);
      if (raw === null) return null;
      const read = readRow(cognitoSubjectCodec, raw);
      if (!read.ok) throw new Error(`対応の行の形が合わない: ${read.reason}`);
      return { userId: read.row.user_id as Id<"usr">, boundAuthTime: read.row.bound_auth_time };
    },

    // 行があれば expire_at によらず返す（TTL の削除は遅れる）
    async sessionRevocation(cognitoSub, sessionId) {
      const raw = await db.get("users", { pk: `COGNITO#${cognitoSub}`, sk: `REVOKED#${sessionId}` }, true);
      if (raw === null) return null;
      const read = readRow(sessionRevocationCodec, raw);
      if (!read.ok) throw new Error(`セッションの取り消しの行の形が合わない: ${read.reason}`);
      return { revokedAt: read.row.revoked_at };
    },

    async cognitoIdentity(username) {
      const user = await cognito.getUser(username);
      if (user === null || user.identities.length !== 1) return null;
      const identity = user.identities[0];
      if (identity === undefined) return null;
      const idp = (["google", "github"] as const).find((name) => idps[name] === identity.providerName);
      if (idp === undefined) return null;
      return { cognitoSub: user.sub, idp, subject: identity.userId, email: user.email, emailVerified: user.emailVerified };
    },
  };
}
