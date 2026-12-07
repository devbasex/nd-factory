import { createHash } from "node:crypto";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { GITHUB_CODE_KEEP_MS, githubCodeCodec } from "@nd-factory/contracts/rows/users";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { CodeMarkPort } from "./ports.ts";

// 使った認可コードの印のポートの中身。認可コードの値は持たず、SHA-256 の 16 進を鍵にする

export function codeDigestOf(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

// 行が無いときだけ書く。同じコードの要求が並んでも、書けるのは 1 つだけ。表に届かない失敗はそのまま投げる（呼んだ端点が 503 にする）
export function createCodeMarks(db: Db, clock: Clock): CodeMarkPort {
  return {
    async markUsed(code) {
      const usedAt = clock.epochMs();
      const item = rowToCreate(githubCodeCodec, {
        code_sha256: codeDigestOf(code),
        used_at: new Date(usedAt).toISOString(),
        expire_at: expireAtSeconds(usedAt + GITHUB_CODE_KEEP_MS),
      });
      const outcome = await writeAtomically(db, [putIfAbsent({ table: "users", item, onConflict: "fail" })]);
      return outcome.ok ? "marked" : "already_used";
    },
  };
}
