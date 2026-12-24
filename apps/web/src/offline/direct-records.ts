import type { Clock } from "@nd-factory/core/clock";
import { withAuthzLock } from "./authz.ts";
import { tagOf, unseal } from "./crypto.ts";
import { type DeviceDb, type HeldRow, nextSeq } from "./db.ts";
import { commitGuarded, type Guard, type Owner, prepareGuard, sameBytes } from "./guarded-commit.ts";
import { type HeldItem, readable, readHeldAuthz } from "./held-store.ts";
import { type HeldCheck, locked, type OutboxBody, outboxRowOf } from "./outbox.ts";

// フロントから直に送る書き込みの「送信中」の記録の、端末のデータを使えるときの置き場（#28 の設計書の「ページを離れた後の引き継ぎ」）。
// 記録は #12 の保留の件（結果の分からない件）として暗号化して置き、保留の件の一覧に出る。利用者が一覧で破棄すると消える。
// 同じ利用者・操作・対象の記録の確認と登録は、保留の件を書く錠（nd-outbox）の中で 1 つのトランザクションで行う

// 記録に要る項目。フロントの側（screens/shared/write.ts の UnconfirmedWrite）はこれに項目を足した形を渡す
/** フロントの側の記録の型が満たす形。今はテストだけが名前で使う @internal */
export type DirectWrite = {
  // 押下ごとの識別子（buildItem の localId）。答えの ID（answerTag）はこれから作る
  id: string;
  operation: string;
  userId: string;
  // 対象（ルートの ID から作った文字列）
  target: string;
  projectId: string | null;
  // 保留の件の一覧に出す入力欄の値。秘密の項目を持つ操作は持たない
  input?: unknown;
  sentAt: number | null;
  // 送っている最中は sending。結果が分からないまま送り直しと読み直しを止めたら stopped
  phase?: "sending" | "stopped";
  // 確かめ直して対象から読めたこと。保留の件の一覧に出す
  checked?: HeldCheck;
};

// denied は残った記録のプロジェクトを今の権限で見られると確かめられない。中身は返さず、新しい件も置かない
type DirectClaim<W> = { kind: "created" } | { kind: "denied" } | { kind: "existing"; write: W } | { kind: "session" };

// フロントの側の型（UnconfirmedWrite）をこのモジュールが知らずに済むよう、メソッドを記録の型で総称にする
export type DirectRecordStore = {
  // anew は新しいキーで始め直す件で、残った件があっても並べて置く
  claim<W extends DirectWrite>(write: W, anew: boolean): Promise<DirectClaim<W>>;
  // 記録が残っていれば書き換える。利用者が破棄していれば作り直さない
  update<W extends DirectWrite>(write: W): Promise<void>;
  remove<W extends DirectWrite>(write: W): Promise<void>;
};

// 暗号文の中身。保留の件の一覧（held-store.ts の visibleFieldsOf）が読む項目を送る列の件と同じ名前で持ち、記録そのものを direct に持つ
type DirectBody<W> = OutboxBody & { direct: W };

const KIND = "direct" as const;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * 記録を確かめるタブが持つロックの名前。利用者の ID・操作の名前・対象の ID の SHA-256 で、推し量れない値で中身を持たない。
 * フロントの書き込み（screens/shared/write.ts）がこの名前で取り、送っている最中かどうかの見分け（withoutSending）が引く
 */
export async function lockNameOf(write: Pick<DirectWrite, "userId" | "operation" | "target">): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([write.userId, write.operation, write.target]));
  return `nd-direct-${hex(await crypto.subtle.digest("SHA-256", data))}`;
}

/**
 * 保留の件から、今どこかのタブが送っている最中の直の送信の記録を除く（#966）。送っている最中とは、記録が sending で、
 * その操作と対象のロックをどれかのタブが持つ件である。保留の件の読み出し（read）の前と後の両方でロックを引き、どちらかで持たれていれば
 * 送っている最中とする（記録はロックを取ってから置き、消してからロックを放すので、読んだ記録はその間に必ず持たれる）。
 * ページを閉じて残った sending の記録はロックが無いので除かない。ロックを引けない環境では何も除かない
 */
export async function withoutSending(
  read: () => Promise<HeldItem[]>,
  locks: Pick<LockManager, "query"> | undefined,
): Promise<HeldItem[]> {
  const heldNames = async () => new Set(locks === undefined ? [] : ((await locks.query()).held ?? []).map((lock) => lock.name));
  const before = await heldNames();
  const items = await read();
  const sending = items.filter((item) => item.kind === KIND && (item.body as DirectBody<DirectWrite> | null)?.direct?.phase === "sending");
  if (sending.length === 0) return items;
  const after = await heldNames();
  const tags = new Set<string>();
  for (const item of sending) {
    const name = await lockNameOf((item.body as DirectBody<DirectWrite>).direct);
    if (before.has(name) || after.has(name)) tags.add(item.answerTag);
  }
  return items.filter((item) => !tags.has(item.answerTag));
}
// ログインの行は token の取り直しでも書き換わるので、照合からやり直す
const ATTEMPTS = 3;

export function createDirectRecords(d: { db: DeviceDb; owner: Owner; clock: Clock; notify: () => void }): DirectRecordStore {
  const { db, owner } = d;

  const bodyOf = <W extends DirectWrite>(write: W, pressedAt: number, seq: number): DirectBody<W> => ({
    operation: write.operation,
    targetId: write.target,
    projectId: write.projectId,
    input: write.input ?? null,
    // 冪等キーと本文は direct の中だけに持ち、送る列の件の項目には写さない
    idempotencyKey: null,
    localId: write.id,
    pressedAt,
    pressedFloor: null,
    seq,
    sendStarted: true,
    sentAt: write.sentAt,
    ...(write.checked === undefined ? {} : { checked: write.checked }),
    direct: write,
  });

  // 答えの ID は送る列の件と同じく localId（記録の id）の HMAC（outbox.ts の localIdOf）。
  // 同じ操作と対象の記録の行。対象の列は送る列の件と同じ作り方（outboxRowOf）の HMAC で、中身を持たない
  const sameTarget = (rows: HeldRow[], targetTag: string) => rows.filter((row) => row.kind === KIND && row.targetTag === targetTag);

  // 照合を通したときだけ書く。照合が外れ続けたら null
  async function guarded<T>(fn: (guard: Guard) => Promise<T | "retry">): Promise<T | null> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const guard = await prepareGuard(db, owner, { readAuthz: false });
      if (guard === null) return null;
      const result = await fn(guard);
      if (result !== "retry") return result;
    }
    return null;
  }

  return {
    claim: <W extends DirectWrite>(write: W, anew: boolean) =>
      locked(async (): Promise<DirectClaim<W>> => {
        if (write.userId !== owner.userId) return { kind: "session" };
        const result = await guarded(async (guard): Promise<DirectClaim<W> | "retry"> => {
          const body = bodyOf(write, d.clock.epochMs(), await nextSeq(db));
          const row = { ...(await outboxRowOf(guard.keys, body, KIND)), holdReason: "unknown-result" as const };
          const seen = sameTarget(await db.getAll("held"), row.targetTag);
          if (!anew) {
            // 新しく始め直した件ほど後に登録したので、番号（タブをまたいで重ならない）の大きい件を返す
            const bodies = await Promise.all(seen.map((r) => unseal<DirectBody<W>>(guard.keys.key, r).catch(() => null)));
            const found = bodies.filter((b) => b?.direct !== undefined).sort((a, b) => b!.seq - a!.seq)[0];
            if (found != null) {
              // 保留の件の一覧と同じ照合。プロジェクトに属さない記録は、持ち主の照合だけで返す
              const visible =
                found.projectId === null ||
                (await withAuthzLock("shared", async () => readable(found, await readHeldAuthz(db, guard.keys))));
              return visible ? { kind: "existing", write: found.direct } : { kind: "denied" };
            }
          }
          const committed = await commitGuarded(guard, async (tx) => {
            const held = tx.objectStore("held");
            // 読んだときから同じ対象の記録が増えも減りも変わりもしていないときだけ足す
            const now = sameTarget(await held.getAll(), row.targetTag);
            const unchanged = now.length === seen.length && now.every((r) => seen.some((s) => s.answerTag === r.answerTag && sameBytes(s.iv, r.iv)));
            if (!unchanged || (await held.get(row.answerTag)) !== undefined) return false;
            await held.add(row);
            return true;
          });
          return committed === "committed" ? { kind: "created" } : "retry";
        });
        if (result === null) return { kind: "session" };
        if (result.kind === "created") d.notify();
        return result;
      }),

    update: <W extends DirectWrite>(write: W) =>
      locked(async () => {
        const written = await guarded(async (guard) => {
          const { tagKey, key } = guard.keys;
          const answerTag = await tagOf(tagKey, write.id);
          const before = await db.get("held", answerTag);
          if (before === undefined) return false;
          const body = await unseal<DirectBody<W>>(key, before).catch(() => null);
          if (body === null) return false;
          const row = { ...(await outboxRowOf({ key, tagKey }, bodyOf(write, body.pressedAt, body.seq), KIND)), holdReason: before.holdReason };
          const committed = await commitGuarded(guard, async (tx) => {
            const current = await tx.objectStore("held").get(answerTag);
            if (current === undefined || !sameBytes(current.iv, before.iv)) return false;
            await tx.objectStore("held").put(row);
            return true;
          });
          return committed === "committed" ? true : "retry";
        });
        if (written === true) d.notify();
      }),

    remove: <W extends DirectWrite>(write: W) =>
      locked(async () => {
        const removed = await guarded(async (guard) => {
          const answerTag = await tagOf(guard.keys.tagKey, write.id);
          const seen = { found: false };
          const committed = await commitGuarded(guard, async (tx) => {
            const current = await tx.objectStore("held").get(answerTag);
            seen.found = current?.kind === KIND;
            if (seen.found) await tx.objectStore("held").delete(answerTag);
            return true;
          });
          return committed === "committed" ? seen.found : "retry";
        });
        if (removed === true) d.notify();
      }),
  };
}
