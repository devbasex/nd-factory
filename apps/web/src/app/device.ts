import { type ApiSender, createApiSender } from "../offline/api-transport.ts";
import { conversationIdOf } from "../offline/conversation.ts";
import { addDenied, judgeVisibility, nextAuthz, withAuthzLock } from "../offline/authz.ts";
import { createCacheStore } from "../offline/cache-store.ts";
import { createHeldStore, visibleFieldsOf } from "../offline/held-store.ts";
import { deleteDeviceData, forgetDeviceMemory, recordDiscardConfirmation, settleForSignout } from "../offline/erase.ts";
import { createOwner, deleteDeviceDb, nextSeq, openDeviceDb, readOwner } from "../offline/db.ts";
import { commitGuarded, prepareGuard } from "../offline/guarded-commit.ts";
import { runMigrations } from "../offline/migrate.ts";
import { createDeviceView } from "./device-view.ts";
import { operationClassOf } from "../offline/operation-classes.ts";
import { createLoginStore, sessionFingerprint } from "../offline/login-store.ts";
import { createOutbox } from "../offline/outbox.ts";
import { createPendingStore } from "../offline/pending-store.ts";
import { rollbackQuarantine, SIGNIN_LOCK, unreadableQuarantine } from "../offline/quarantine.ts";
import { createSender } from "../offline/send.ts";
import { createSendWait } from "../offline/send-wait.ts";
import { snapshotKindOf } from "../offline/snapshot-kinds.ts";
import { createSync, type SyncReaders } from "../offline/sync.ts";
import { frameClientOf, readAllPages } from "./operations.ts";
import { runSignout, runUnlinkCurrent } from "./signout.ts";

// 端末のデータの部品。本番の起動が呼ぶのはログインのキャッシュだけで、写し・送る列・そろえ方は #196 の切り替えまで呼ばない

// 操作の形が未定の読み出しは一時の失敗にする。何も消さない
const temporary = async () => ({ kind: "temporary" as const });

// そろえ方の読み手。段 1 の見られるプロジェクトとチームは、枠のクライアントで projects.list と teams.list の全ページを読む。
// 送るセッションの照合は送信の口が持つので、ここでは端末のデータの持ち主を読まない。
// 件の対象は、会話の投稿と取り下げの件だけを読み直す（拒まれた件の先映しを戻す）。
// 割り当ての移し・見ている画面・一覧・ほかの件の対象の読み出しは、それを読む画面の操作の形が決まるまで一時の失敗にする
export function createReaders(send: ApiSender): SyncReaders {
  const client = frameClientOf(send);
  return {
    async projects() {
      const read = await readAllPages(client, "projects.list");
      return read.kind === "ok" ? { ...read, items: read.items.map((p) => ({ id: p.project_id, teamId: p.team_id, name: p.name })) } : read;
    },
    async teams() {
      const read = await readAllPages(client, "teams.list");
      return read.kind === "ok" ? { ...read, items: read.items.map((t) => ({ id: t.team_id })) } : read;
    },
    transfers: temporary,
    screen: temporary,
    lists: temporary,
    // 会話の先頭のページを読み直す。アイテムの 404 は値を null にして、写しを消させる
    async target(_owner, item) {
      const organizerId = conversationIdOf(item);
      if (organizerId === null) return "temporary";
      const reply = await send({ name: "organizer_messages.list", items: [{ organizer_id: organizerId }] });
      if (reply.kind !== "response" || !reply.result.ok) return "temporary";
      const first = reply.result.results[0] as { ok: true; items: unknown[] } | { ok: false; status: number } | undefined;
      const snapshot = { kind: "organizer-messages" as const, targetId: organizerId };
      if (first?.ok === true) return { ...snapshot, value: first.items };
      return first?.status === 404 ? { ...snapshot, value: null } : "temporary";
    },
  };
}

export const DEVICE_PARTS = {
  createDeviceView,
  createApiSender,
  createSendWait,
  createSender,
  createSync,
  createReaders,
  openDeviceDb,
  readOwner,
  createOwner,
  nextSeq,
  deleteDeviceDb,
  runMigrations,
  snapshotKindOf,
  judgeVisibility,
  nextAuthz,
  addDenied,
  withAuthzLock,
  prepareGuard,
  commitGuarded,
  createCacheStore,
  operationClassOf,
  createOutbox,
  createHeldStore,
  visibleFieldsOf,
  rollbackQuarantine,
  unreadableQuarantine,
  recordDiscardConfirmation,
  settleForSignout,
  deleteDeviceData,
  forgetDeviceMemory,
  createLoginStore,
  sessionFingerprint,
  createPendingStore,
  runSignout,
  runUnlinkCurrent,
  signinLock: SIGNIN_LOCK,
};
