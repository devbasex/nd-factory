import { errorNameOf, type Logger } from "@nd-factory/core/log";
import { withAuthzLock } from "../offline/authz.ts";
import { type DeviceDb, readOwner } from "../offline/db.ts";
import { withoutSending } from "../offline/direct-records.ts";
import { type Owner, sameBytes, sessionMatches } from "../offline/guarded-commit.ts";
import { type HeldItem, type HeldStore, type HeldView, readHeldAuthz, visibleFieldsOf } from "../offline/held-store.ts";
import type { Outbox } from "../offline/outbox.ts";
import { unreadableQuarantine } from "../offline/quarantine.ts";
import { deadlineOf, type DeviceState } from "./device-state.ts";

// 端末の送る列と保留を読み直し、フロントが出す値へ反映する

type ReadingDeps = {
  db: DeviceDb;
  owner: Owner;
  outbox: Outbox;
  heldStore: HeldStore;
  locks: Pick<LockManager, "query"> | undefined;
  state: DeviceState;
  log: Pick<Logger, "warn">;
  onStale: () => void;
};

export type DeviceReading = ReturnType<typeof createDeviceReading>;

export function createDeviceReading({ db, owner, outbox, heldStore, locks, state, log, onStale }: ReadingDeps) {
  // 送れなかったか結果が分からないままになった保留の件。送っている最中の直の送信の記録は数えず、一覧にも出さない
  const settledHeld = () => withoutSending(() => heldStore.list(), locks);

  // 別のタブで利用者かセッションが替わっていた。表示済みの件と件数を消してから、起動の照合へ戻す
  const dropStale = () => {
    state.clear();
    onStale();
  };

  let authzIv: Uint8Array | null = null;
  async function reread(): Promise<void> {
    // 復号と、読めない行を保留へ移す処理は、このタブのセッションが端末の持ち主に合うときだけ行う
    if (!(await sessionMatches(db, owner))) return dropStale();
    const { items } = await outbox.readBatch();
    const found = await unreadableQuarantine(db, owner.userId, () => owner.fingerprint, owner.flagged);
    const quarantined = typeof found === "string" ? null : found;
    const held = (await settledHeld()).length + (quarantined?.items.length ?? 0);
    const iv = (await db.get("authz", "authz"))?.iv ?? null;
    // 読んでいる間に替わっていれば、読んだ件を出さない
    if (found === "stale" || !(await sessionMatches(db, owner))) return dropStale();
    for (const item of items) state.targets.set(item.answerTag, item.targetId);
    const authzChanged = !sameBytes(iv, authzIv);
    authzIv = iv;
    const { authzMark } = state.snapshot();
    state.publish({
      authzMark: authzChanged ? authzMark + 1 : authzMark,
      pending: items
        .filter((item) => item.kind === "confirm")
        .map(({ answerTag, operation, targetId, pressedAt }) => ({
          answerTag,
          operation,
          targetId,
          deadline: deadlineOf(pressedAt),
        })),
      queued: items.filter((item) => item.kind === "queued").length,
      held,
      quarantined,
    });
  }

  // 送る列が変わったかもしれないとき（読み直しの後）に呼ぶ確かめ
  const checks = new Set<() => void>();

  // 読み直しは 1 つずつ行う。後に始めた読み直しが、先の古い結果で上書きされないようにする
  let reading: Promise<void> = Promise.resolve();

  return {
    refresh(): Promise<void> {
      reading = reading
        .then(reread)
        .catch((error: unknown) => log.warn("端末のデータを読めない", { error: errorNameOf(error) }))
        .then(() => {
          for (const check of [...checks]) check();
        });
      return reading;
    },
    // 読み直しのたびに check を呼ぶ。戻り値で外す
    afterRead(check: () => void): () => void {
      checks.add(check);
      return () => void checks.delete(check);
    },
    // フロントへ反映する側は shared の錠で読む。記録はこの錠の間は書き換わらない
    readHeld: () =>
      withAuthzLock("shared", async (): Promise<HeldView[] | "stale"> => {
        if (!(await sessionMatches(db, owner))) return "stale";
        const keys = await readOwner(db);
        const record = keys === null ? null : await readHeldAuthz(db, keys);
        const items = await settledHeld();
        if (!(await sessionMatches(db, owner))) return "stale";
        return items.map((item) => visibleFieldsOf(item, record));
      }),
    heldItems: async (): Promise<HeldItem[]> => ((await sessionMatches(db, owner)) ? settledHeld() : []),
    settled: () => reading,
  };
}
