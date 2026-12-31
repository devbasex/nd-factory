import { errorNameOf, type Logger } from "@nd-factory/core/log";
import { judgeVisibility, withAuthzLock } from "../offline/authz.ts";
import type { GenerationStore } from "../offline/authz-generation.ts";
import type { CacheStore } from "../offline/cache-store.ts";
import { type DeviceDb, nextSeq } from "../offline/db.ts";
import { commitGuarded, type Owner, prepareGuard, sessionMatches } from "../offline/guarded-commit.ts";
import { projectIdsOf, type SnapshotKind } from "../offline/snapshot-kinds.ts";

// 端末のキャッシュの写しを、見られるかを判定して読み、フロントの状態を置く

// 写しの読み出しの結果。value は判定を通った写しと、判定に使った失効の世代。held は保留中のプロジェクトの写しか、
// 記録に入っていない失効があるか世代を読めないとき。none は写しが無いか見られない対象、session はセッションの替わり
export type SnapshotRead =
  | { kind: "value"; value: unknown; receivedAt: number; generation: number }
  | { kind: "none" | "held" | "session" };

// フロントの状態の写しの種類と、その対象の ID（利用者ごとの鍵で分かれるので、対象は 1 つだけ。セッションごとに持つものは、対象を分ける）
export type ScreenStateKind = "last-conversation" | "selected-team" | "team-places" | "setup-done" | "session-marks" | "system-messages" | "past-sessions" | "feature-flags" | "acceptance-tests" | "machine-status";
export const STATE_TARGET = "self";

type CopiesDeps = { db: DeviceDb; owner: Owner; cache: CacheStore; generation: GenerationStore; log: Pick<Logger, "warn"> };

export function createDeviceCopies({ db, owner, cache, generation, log }: CopiesDeps) {
  // 写しを出す前の判定は、apply と同じく共有ロックの内側で行う。失効の書き込みはその間に挟まらない
  const readSnapshot = (kind: SnapshotKind, targetId: string): Promise<SnapshotRead> =>
    withAuthzLock("shared", async (): Promise<SnapshotRead> => {
      const guard = await prepareGuard(db, owner);
      if (guard === null) return { kind: "session" };
      const found = await cache.read(kind, targetId);
      if (found === null) return { kind: "none" };
      const current = generation.read();
      if (current === null || (guard.authz?.generation ?? 0) < current) return { kind: "held" };
      const verdicts = projectIdsOf(kind, found.value).map((project) => judgeVisibility(guard.authz, { project }, found.fetchSeq));
      if (verdicts.includes("hold")) return { kind: "held" };
      if (verdicts.includes("drop")) return { kind: "none" };
      // 読んでいる間に替わっていれば、読んだ写しを出さない
      if (!(await sessionMatches(db, owner))) return { kind: "session" };
      return { kind: "value", value: found.value, receivedAt: found.receivedAt, generation: current };
    });

  async function remember(kind: ScreenStateKind, value: unknown, targetId = STATE_TARGET): Promise<void> {
    try {
      await withAuthzLock("shared", async () => {
        const guard = await prepareGuard(db, owner);
        if (guard === null) return;
        const write = await cache.prepareReplace(guard, kind, targetId, value, await nextSeq(db));
        if (write !== null) await commitGuarded(guard, write);
      });
    } catch (error) {
      log.warn("フロントの状態を保存できない", { kind, error: errorNameOf(error) });
    }
  }

  async function forgetOthers(kind: ScreenStateKind, targetIds: readonly string[]): Promise<void> {
    try {
      await withAuthzLock("shared", async () => {
        const guard = await prepareGuard(db, owner, { readAuthz: false });
        if (guard !== null) await cache.dropOthers(guard, kind, targetIds);
      });
    } catch (error) {
      log.warn("フロントの状態を消せない", { kind, error: errorNameOf(error) });
    }
  }

  return { readSnapshot, remember, forgetOthers };
}
