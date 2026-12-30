import type { Clock } from "@nd-factory/core/clock";
import type { IDBPObjectStore } from "idb";
import { seal, tagOf, unseal } from "./crypto.ts";
import { type DeviceDb, type DeviceSchema, type HeldRow, type HoldReason, nextSeq, type OutboxRow, readOwner } from "./db.ts";
import { commitGuarded, type GuardedTx, type Owner, prepareGuard, sameBytes, sameRow } from "./guarded-commit.ts";
import { MissingCheckError, missingChecks, operationClassOf } from "./operation-classes.ts";

// 送る列（キャッシュして送ると確定待ち）。件は利用者の入力を持つので、端末の判断では消さず保留へ移す（IW13）

/** 1 回の押下で、同じ答えを届ける件のまとまり。id は押下ごとに違い、targetIds は届けるすべての対象（自分を含む） */
export type Together = { id: string; targetIds: readonly string[] };

export type Draft = {
  operation: string;
  targetId: string;
  projectId: string | null;
  input: unknown;
  // 確定待ちだけが持つ、読んだときの照合の値
  check?: Record<string, string | number | null>;
  // 割り当ての受け入れだけが持つ、押した時点の受け入れ先
  transfer?: { teamId: string; transferId: string };
  // まとめて押した件だけが持つ。取り下げるときに、押した時点の相手をここから引く
  together?: Together;
  pressedFloor?: number | null;
  // 共通の組み立て（item-build.ts の buildItem）が完全なアイテムの形で検査したアイテム。送るときはこれをそのまま送る
  item: Record<string, unknown>;
  // 端末の中で件を指す識別子。答えの ID（answerTag）はこれから作る
  localId: string;
  // 冪等キー。操作の定義が冪等キーを持つときだけ値を持ち、アイテムの idempotency_key と同じである
  idempotencyKey: string | null;
};

/**
 * 結果の分からない直の送信を確かめ直して、対象から読めたこと（web-data.md の「結果の分からない送信の確かめ直し」）。
 * answered は別の回答で確定した、withdrawn は依頼が取り下げられた、waiting はまだ待っている（回答が届いていない）、
 * unreadable は対象を読めなかった。title は読めた対象の題で、読めなければ null
 */
export type HeldCheck = {
  state: "answered" | "withdrawn" | "waiting" | "unreadable";
  title: string | null;
  answer: { word: string; option: string | null; reason: string | null; step: number | null; answered_by_name: string; answered_at: string } | null;
};

/** 暗号文の中の項目（#12 の設計書の「送る列の 1 件の中身」）。#28 より前に置いた旧形式の件は item と localId を持たない */
export type OutboxBody = Omit<Draft, "pressedFloor" | "item" | "localId" | "idempotencyKey"> & {
  idempotencyKey: string | null;
  localId?: string;
  item?: Record<string, unknown>;
  pressedAt: number;
  pressedFloor: number | null;
  seq: number;
  sendStarted: boolean;
  sentAt: number | null;
  // サーバーが拒んだ件を保留にするときに足す
  result?: { status: number; reason: string };
  // 会話への送信の成功が返した項目の ID。会話の写しへ書けないまま件を残すときに足す
  sentItemId?: string;
  // 送信中に利用者が理由を添えて取り下げた件の、その理由。投稿の成功の後に組む取り下げのアイテムへ渡す
  withdrawReason?: string;
  // フロントから直に送った記録を確かめ直した結果。直の送信の記録だけが持つ
  checked?: HeldCheck;
};

export type OutboxItem = OutboxBody & Pick<OutboxRow, "answerTag" | "targetTag" | "kind" | "projectTag" | "iv">;

type Outcome =
  | { kind: "remove" }
  | { kind: "keep" }
  | { kind: "hold"; reason: HoldReason; result?: OutboxBody["result"] };

// 件を足す前に、別のタブでセッションが替わったと分かった。保存の失敗（通常の Error）と分けて扱う
export class SessionChangedError extends Error {
  constructor() {
    super("セッションが替わったので、送る列に足さなかった");
    this.name = "SessionChangedError";
  }
}

// 送る列と保留の両方を書けるトランザクション（照合した書き込みと、送る列だけを書く書き込みのどちらでもよい）
// 使う操作だけに絞る。ストアの transaction まで含めると、触れるストアの一覧の型も比べ、検査するファイルの構成しだいで代入を断られる
type QueueStore<Name extends "outbox" | "held"> = Pick<IDBPObjectStore<DeviceSchema, Name[], Name, "readwrite">, "get" | "put" | "delete">;
type QueueTx = { objectStore<Name extends "outbox" | "held">(name: Name): QueueStore<Name> };

// 同じ答えの件を送る列から、無ければ保留から消す。どちらかから消したら真
async function removeRow(tx: QueueTx, answerTag: string): Promise<boolean> {
  for (const store of ["outbox", "held"] as const) {
    if ((await tx.objectStore(store).get(answerTag)) === undefined) continue;
    await tx.objectStore(store).delete(answerTag);
    return true;
  }
  return false;
}

// 件の行を保留へ書いてから、送る列から消す（送る列から保留へ移す）
async function toHeld(tx: QueueTx, row: Omit<HeldRow, "holdReason">, reason: HoldReason): Promise<void> {
  const held: HeldRow = { ...row, holdReason: reason };
  await tx.objectStore("held").put(held);
  await tx.objectStore("outbox").delete(row.answerTag);
}

export type Outbox = {
  // also は、件を足すのと同じトランザクションで書くもの。セッションが替わっていれば SessionChangedError を投げる
  enqueue(owner: Owner, draft: Draft, also?: (tx: GuardedTx) => Promise<boolean>): Promise<OutboxItem>;
  // 呼び出し元の照合したトランザクションの中で、同じ答えの件を送る列から、無ければ保留から消す
  removeIn(tx: GuardedTx, answerTag: string): Promise<boolean>;
  find(answerTag: string): Promise<{ item: OutboxItem; held: boolean } | null>;
  // 読んだときから行が変わっていないときだけ、送る列から消すか保留に移す。change は保留へ移す件の本文に足す
  takeBack(item: OutboxItem, outcome: Exclude<Outcome, { kind: "keep" }>, change?: Partial<OutboxBody>): Promise<boolean>;
  readBatch(): Promise<{ items: OutboxItem[]; unreadable: string[] }>;
  markSendStarted(item: OutboxItem, sentAt: number | null): Promise<OutboxItem | null>;
  // 成功の応答が返した項目の ID を、送る列の件に書く。also は同じ照合したトランザクションで書くもの。
  // seenIv は呼び出し元が件の行を読んだときの iv。noted のとき以外は何も書かない（also も書かない）。
  // セッションが替わっていれば stale、送る列に件が無ければ missing、件はあるが iv が seenIv と違えば changed
  noteSentItem(
    owner: Owner,
    answerTag: string,
    seenIv: Uint8Array,
    itemId: string,
    also?: (tx: GuardedTx) => Promise<boolean>,
  ): Promise<"noted" | "missing" | "changed" | "stale">;
  // 印を戻した件を返す。置き換えられて消えたか、行が変わっていれば null
  unmarkSendStarted(item: OutboxItem): Promise<OutboxItem | null>;
  settle(item: OutboxItem, outcome: Outcome): Promise<"removed" | "held" | "kept" | "missing">;
  moveToHeld(answerTags: string[], reason: HoldReason): Promise<number>;
  // 送り始めの印を付けた後、リクエストを始める前に取り下げで保留へ移った同じ件を、送らなかった件として消す
  dropWithdrawnUnsent(item: OutboxItem): Promise<boolean>;
  // 送ったときの件が取り下げで保留へ移っていれば、その保留の行の iv と添えた理由。無いか別の件なら null
  withdrawnOf(item: OutboxItem): Promise<{ iv: Uint8Array; reason?: string } | null>;
  countPending(owner: Owner): Promise<{ confirm: number; queued: number; held: number }>;
};

/** 件の識別子。新しい形式は localId、旧形式は今までの冪等キー（今の answerTag を変えないため）。テストが確かめるために書き出す @internal */
export function localIdOf(body: Pick<OutboxBody, "localId" | "idempotencyKey">): string {
  const id = body.localId ?? body.idempotencyKey;
  if (id === null) throw new Error("件の識別子が無い");
  return id;
}

/** 送る列の行。答えの ID・対象・プロジェクトをタグにし、中身を暗号化する（enqueue・隔離からの戻し・直の送信の記録で共有する） */
export async function outboxRowOf<K extends HeldRow["kind"] = OutboxRow["kind"]>(
  keys: { key: CryptoKey; tagKey: CryptoKey },
  body: OutboxBody,
  kind: K,
): Promise<Omit<OutboxRow, "kind"> & { kind: K }> {
  return {
    answerTag: await tagOf(keys.tagKey, localIdOf(body)),
    targetTag: await tagOf(keys.tagKey, body.operation, body.targetId),
    kind,
    ...(body.projectId === null ? {} : { projectTag: await tagOf(keys.tagKey, body.projectId) }),
    ...(await seal(keys.key, body)),
  };
}

// 後から押した件の番号が、先に押した件の保存より先に取られないようにする錠。持つ間はネットワークを待たない。
// 直の送信の記録（direct-records.ts）も、保留の件を書く錠としてこれを使う
export const locked = async <T>(fn: () => Promise<T>): Promise<T> => await navigator.locks.request("nd-outbox", fn);

async function ownerKeys(db: DeviceDb) {
  const owner = await readOwner(db);
  if (owner === null) throw new Error("端末のデータベースに持ち主がいない");
  return owner;
}

// 送る列と保留の件を書くトランザクション。隔離している間は書かない
async function writing(db: DeviceDb) {
  const tx = db.transaction(["keys", "outbox", "held"], "readwrite");
  const keys = await tx.objectStore("keys").get("main");
  if (keys === undefined || keys.switching === true) {
    tx.abort();
    await tx.done.catch(() => {});
    throw new Error("送る列を書けない（持ち主がいないか、隔離している）");
  }
  return tx;
}

async function itemOf(key: CryptoKey, row: OutboxRow): Promise<OutboxItem> {
  const { data: _data, ...columns } = row;
  return { ...(await unseal<OutboxBody>(key, row)), ...columns };
}

// 行を復号して本文の一部を差し替え、暗号化し直した行
async function resealedRow<R extends OutboxRow | HeldRow>(key: CryptoKey, row: R, change: Partial<OutboxBody>): Promise<R> {
  const body: OutboxBody = { ...(await unseal<OutboxBody>(key, row)), ...change };
  return { ...row, ...(await seal(key, body)) };
}

// 件の中身を書き直す。読んだ後に行が変わっていれば null
async function rewrite(db: DeviceDb, item: OutboxItem, change: Partial<OutboxBody>): Promise<OutboxItem | null> {
  const { key } = await ownerKeys(db);
  const row = await db.get("outbox", item.answerTag);
  if (row === undefined || !sameBytes(row.iv, item.iv)) return null;
  const next: OutboxRow = await resealedRow(key, row, change);
  const tx = await writing(db);
  const current = await tx.objectStore("outbox").get(item.answerTag);
  const unchanged = sameRow(current, item.iv);
  if (unchanged) await tx.objectStore("outbox").put(next);
  await tx.done;
  return unchanged ? itemOf(key, next) : null;
}

async function moveToHeld(db: DeviceDb, answerTags: string[], reason: HoldReason): Promise<number> {
  const tx = await writing(db);
  let moved = 0;
  for (const answerTag of answerTags) {
    const row = await tx.objectStore("outbox").get(answerTag);
    if (row === undefined) continue;
    await toHeld(tx, row, reason);
    moved += 1;
  }
  await tx.done;
  return moved;
}

// 同じ対象の、まだ送り始めていない確定待ち（後から押した件で置き換える。IW3）
async function unsentConfirms(db: DeviceDb, key: CryptoKey, targetTag: string): Promise<OutboxRow[]> {
  const found: OutboxRow[] = [];
  for (const row of await db.getAllFromIndex("outbox", "targetTag", targetTag)) {
    const body = await unseal<OutboxBody>(key, row).catch(() => null);
    if (row.kind === "confirm" && body?.sendStarted === false) found.push(row);
  }
  return found;
}

// 取り下げで保留へ移った、送ったときの件の保留の行の iv。取り下げは行をそのまま移すので、印を付けた後の暗号文と
// 同じなら同じ件である。理由を添えた取り下げは理由を足して暗号化し直すので、理由と送る列の番号で同じ件と確かめる
async function withdrawnOf(db: DeviceDb, item: OutboxItem): Promise<{ iv: Uint8Array; reason?: string } | null> {
  const row = await db.get("held", item.answerTag);
  if (row === undefined) return null;
  const { key } = await ownerKeys(db);
  const body = await unseal<OutboxBody>(key, row).catch(() => null);
  const reason = body?.withdrawReason === undefined ? {} : { reason: body.withdrawReason };
  if (sameBytes(row.iv, item.iv)) return { iv: row.iv, ...reason };
  const resealed = body !== null && body.withdrawReason !== undefined && body.seq === item.seq && body.sendStarted;
  return resealed ? { iv: row.iv, ...reason } : null;
}

const find = (db: DeviceDb): Outbox["find"] => async (answerTag) => {
  const { key } = await ownerKeys(db);
  const queued = await db.get("outbox", answerTag);
  if (queued !== undefined) return { item: await itemOf(key, queued), held: false };
  const row = await db.get("held", answerTag);
  // 直に送った書き込みの記録（kind が direct）は送る列の件ではない
  if (row === undefined || row.kind === "direct") return null;
  const { holdReason: _reason, kind, ...rest } = row;
  return { item: await itemOf(key, { ...rest, kind }), held: true };
};

const takeBack = (db: DeviceDb): Outbox["takeBack"] => async (item, outcome, change) => {
  // 本文に足すものがあれば、読んだときの行から暗号化し直しておく（書き込みの中では暗号化を待てない）
  const resealed =
    change === undefined || outcome.kind !== "hold"
      ? null
      : await (async () => {
          const { key } = await ownerKeys(db);
          const seen = await db.get("outbox", item.answerTag);
          return seen === undefined || !sameBytes(seen.iv, item.iv) ? null : resealedRow(key, seen, change);
        })();
  const tx = await writing(db);
  const row = await tx.objectStore("outbox").get(item.answerTag);
  const unchanged = row !== undefined && sameBytes(row.iv, item.iv) && (change === undefined || outcome.kind !== "hold" || resealed !== null);
  if (unchanged) {
    if (outcome.kind === "hold") await toHeld(tx, resealed ?? row, outcome.reason);
    else await tx.objectStore("outbox").delete(item.answerTag);
  }
  await tx.done;
  return unchanged;
};

const enqueue = ({ db, clock }: OutboxDeps): Outbox["enqueue"] => async (owner, draft, also) => {
  const found = operationClassOf(draft.operation);
  if (found.class === "online") throw new Error(`つながってから押す操作は送る列に入れない: ${draft.operation}`);
  const missing = missingChecks(draft.operation, draft.check);
  if (missing.length > 0) throw new MissingCheckError(draft.operation, missing);
  return locked(async () => {
    const seq = await nextSeq(db);
    // キーと識別子は共通の組み立てが作ったものをそのまま持つ。ここでは作らない
    const body: OutboxBody = {
      ...draft,
      pressedAt: clock.epochMs(),
      pressedFloor: draft.pressedFloor ?? null,
      seq,
      sendStarted: false,
      sentAt: null,
    };
    // ログインの行は token の取り直しでも書き換わるので、照合からやり直す
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const guard = await prepareGuard(db, owner);
      if (guard === null) throw new SessionChangedError();
      const { key, tagKey } = guard.keys;
      const row = await outboxRowOf({ key, tagKey }, body, found.class);
      const replaced = found.class === "confirm" ? await unsentConfirms(db, key, row.targetTag) : [];
      const result = await commitGuarded(guard, async (tx) => {
        for (const old of replaced) {
          const current = await tx.objectStore("outbox").get(old.answerTag);
          if (!sameRow(current, old.iv)) return false;
          await tx.objectStore("outbox").delete(old.answerTag);
        }
        // 同じ localId の件は 1 つだけにする（同じ押下の件を別のタブが先に足していれば足さない）
        if ((await tx.objectStore("outbox").get(row.answerTag)) !== undefined) return false;
        if ((await tx.objectStore("held").get(row.answerTag)) !== undefined) return false;
        await tx.objectStore("outbox").add(row);
        return also === undefined ? true : also(tx);
      });
      if (result === "committed") return itemOf(key, row);
    }
    throw new Error("操作を保存できない");
  });
};

const readBatch = (db: DeviceDb): Outbox["readBatch"] => () =>
  locked(async () => {
    const owner = await readOwner(db);
    const items: OutboxItem[] = [];
    const unreadable: string[] = [];
    if (owner === null) return { items, unreadable };
    for (const row of await db.getAll("outbox")) {
      try {
        items.push(await itemOf(owner.key, row));
      } catch {
        unreadable.push(row.answerTag);
      }
    }
    if (unreadable.length > 0) await moveToHeld(db, unreadable, "unreadable");
    return { items: items.sort((a, b) => a.seq - b.seq), unreadable };
  });

// 再試行はしない。changed のときに読み直して分け直すのは呼び出し元（send.ts）の役目
const noteSentItem = (db: DeviceDb): Outbox["noteSentItem"] => async (owner, answerTag, seenIv, itemId, also) => {
  const guard = await prepareGuard(db, owner);
  if (guard === null) return "stale";
  const row = await db.get("outbox", answerTag);
  if (row === undefined) return "missing";
  if (!sameBytes(row.iv, seenIv)) return "changed";
  const { key } = guard.keys;
  const next: OutboxRow = await resealedRow(key, row, { sentItemId: itemId });
  // 書き込みの中で件の行が無いか変わっていたと分かったら、ここに残す
  const gone: { why: "missing" | "changed" | null } = { why: null };
  const result = await commitGuarded(guard, async (tx) => {
    const current = await tx.objectStore("outbox").get(answerTag);
    gone.why = current === undefined ? "missing" : sameBytes(current.iv, seenIv) ? null : "changed";
    if (gone.why !== null) return false;
    await tx.objectStore("outbox").put(next);
    return also === undefined ? true : also(tx);
  });
  if (result === "committed") return "noted";
  // 件の行が無いか変わっていたのでなければ、セッションの照合が外れた
  return gone.why ?? "stale";
};

const unmarkSendStarted = (db: DeviceDb): Outbox["unmarkSendStarted"] => async (item) => {
  const same = await db.getAllFromIndex("outbox", "targetTag", item.targetTag);
  const { key } = await ownerKeys(db);
  let replaced = false;
  for (const row of same) {
    if (item.kind !== "confirm" || row.answerTag === item.answerTag) continue;
    if ((await unseal<OutboxBody>(key, row)).seq > item.seq) replaced = true;
  }
  if (!replaced) return rewrite(db, item, { sendStarted: false, sentAt: null });
  const tx = await writing(db);
  await tx.objectStore("outbox").delete(item.answerTag);
  await tx.done;
  return null;
};

// 結果は同じ答えの 1 件にだけ当てる（IW8）
const settle = (db: DeviceDb): Outbox["settle"] => async (item, outcome) => {
  const { key } = await ownerKeys(db);
  // 拒まれた件は、結果を足して暗号化し直してから移す
  let sealed: Awaited<ReturnType<typeof seal>> | null = null;
  if (outcome.kind === "hold" && outcome.result !== undefined) {
    const row = (await db.get("outbox", item.answerTag)) ?? (await db.get("held", item.answerTag));
    if (row !== undefined) {
      const { iv, data } = await resealedRow(key, row, { result: outcome.result });
      sealed = { iv, data };
    }
  }
  const tx = await writing(db);
  const queued = await tx.objectStore("outbox").get(item.answerTag);
  const row = queued ?? (await tx.objectStore("held").get(item.answerTag));
  let done: "removed" | "held" | "kept" | "missing" = row === undefined ? "missing" : "kept";
  if (row !== undefined && outcome.kind === "remove") {
    await removeRow(tx, item.answerTag);
    done = "removed";
  } else if (row !== undefined && outcome.kind === "hold") {
    await toHeld(tx, { ...row, ...sealed }, outcome.reason);
    done = "held";
  }
  await tx.done;
  return done;
};

const dropWithdrawnUnsent = (db: DeviceDb): Outbox["dropWithdrawnUnsent"] => async (item) => {
  const expected = (await withdrawnOf(db, item))?.iv ?? null;
  const tx = await writing(db);
  const row = await tx.objectStore("held").get(item.answerTag);
  const same = expected !== null && row !== undefined && row.holdReason === "unknown-result" && sameBytes(row.iv, expected);
  if (same) await tx.objectStore("held").delete(item.answerTag);
  await tx.done;
  return same;
};

const countPending = (db: DeviceDb): Outbox["countPending"] => async (owner) => {
  const none = { confirm: 0, queued: 0, held: 0 };
  const keys = await readOwner(db);
  if (keys === null || (await tagOf(keys.tagKey, owner.userId)) !== keys.ownerTag) return none;
  const rows = await db.getAll("outbox");
  return {
    confirm: rows.filter((r) => r.kind === "confirm").length,
    queued: rows.filter((r) => r.kind === "queued").length,
    held: await db.count("held"),
  };
};

type OutboxDeps = { db: DeviceDb; clock: Clock };

export function createOutbox({ db, clock }: OutboxDeps): Outbox {
  return {
    enqueue: enqueue({ db, clock }),
    removeIn: removeRow,
    find: find(db),
    takeBack: takeBack(db),
    readBatch: readBatch(db),
    // 送り始めた時刻は 1 回目だけ書く。書き直すと冪等キーの保持期間が延びる
    markSendStarted: (item, sentAt) => rewrite(db, item, item.sendStarted ? {} : { sendStarted: true, sentAt }),
    noteSentItem: noteSentItem(db),
    unmarkSendStarted: unmarkSendStarted(db),
    settle: settle(db),
    moveToHeld: (answerTags, reason) => moveToHeld(db, answerTags, reason),
    dropWithdrawnUnsent: dropWithdrawnUnsent(db),
    withdrawnOf: (item) => withdrawnOf(db, item),
    countPending: countPending(db),
  };
}
