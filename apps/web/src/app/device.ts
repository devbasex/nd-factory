import { createLogger } from "@nd-factory/core/log";
import { type ApiSender, createApiSender } from "../offline/api-transport.ts";
import { conversationIdOf } from "../offline/conversation.ts";
import { addDenied, judgeVisibility, nextAuthz, withAuthzLock } from "../offline/authz.ts";
import { createCacheStore } from "../offline/cache-store.ts";
import { createHeldStore, visibleFieldsOf } from "../offline/held-store.ts";
import { deleteDeviceData, forgetDeviceMemory, onForgetDeviceMemory, recordDiscardConfirmation, settleForSignout } from "../offline/erase.ts";
import { createOwner, deleteDeviceDb, nextSeq, openDeviceDb, readOwner } from "../offline/db.ts";
import { commitGuarded, prepareGuard, sessionMatches } from "../offline/guarded-commit.ts";
import { runMigrations } from "../offline/migrate.ts";
import { createDeviceView, type DeviceViewDeps } from "./device-view.ts";
import { operationClassOf } from "../offline/operation-classes.ts";
import { createLoginStore, sessionFingerprint } from "../offline/login-store.ts";
import { createOutbox } from "../offline/outbox.ts";
import { createPendingStore } from "../offline/pending-store.ts";
import { rollbackQuarantine, SIGNIN_LOCK, unreadableQuarantine, withSigninLock } from "../offline/quarantine.ts";
import { createSender } from "../offline/send.ts";
import { createSendWait } from "../offline/send-wait.ts";
import { snapshotKindOf } from "../offline/snapshot-kinds.ts";
import { createSync, type SyncReaders } from "../offline/sync.ts";
import { frameClientOf, readAllPages } from "./operations.ts";
import { runSignout, runUnlinkCurrent } from "./signout.ts";

// 端末のデータの部品。本番の組み立て（compose.ts）とダミーの組み立て（dummy/device.ts）が使う

/** 端末のデータのフロントが使う、ブラウザーの部品。タブをまたぐ知らせは 1 本の通り道で送る */
export function deviceBrowser(): Pick<DeviceViewDeps, "perfNow" | "document" | "timers" | "channel" | "log" | "locks"> {
  const channel = new BroadcastChannel("nd-device");
  return {
    perfNow: () => performance.now(),
    document,
    locks: navigator.locks,
    timers: { setInterval: (fn, ms) => window.setInterval(fn, ms), clearInterval: (id) => window.clearInterval(id) },
    channel: {
      post: () => channel.postMessage("changed"),
      subscribe(listener) {
        channel.addEventListener("message", listener);
        return () => channel.removeEventListener("message", listener);
      },
    },
    log: createLogger({ request_id: "-", fn: "web", endpoint: "web" }),
  };
}

// 操作の形が未定の読み出しは一時の失敗にする。何も消さない
const temporary = async () => ({ kind: "temporary" as const });

// そろえ方の読み手。段 1 の見られるプロジェクトとチームは、枠のクライアントで projects.list と teams.list の全ページを読む。
// 送るセッションの照合は送信の口が持つので、ここでは端末のデータの持ち主を読まない。
// 件の対象は、会話の投稿と取り下げの件だけを読み直す（拒まれた件の先映しを戻す）。
// 割り当ての移し・見ているページ・一覧・ほかの件の対象の読み出しは、それを読むページの操作の形が決まるまで一時の失敗にする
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
  sessionMatches,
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
  onForgetDeviceMemory,
  createLoginStore,
  sessionFingerprint,
  createPendingStore,
  runSignout,
  runUnlinkCurrent,
  signinLock: SIGNIN_LOCK,
  withSigninLock,
};
