import approvalsGet from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import projectsList from "@nd-factory/contracts/generated/dummy/projects.list.json";
import { defineOperation, okItem, type OperationDef } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import { createLogger } from "@nd-factory/core/log";
import { createReaders } from "../app/device.ts";
import { createDeviceView, type DeviceView, type DeviceViewDeps } from "../app/device-view.ts";
import type { ApiSender } from "../offline/api-transport.ts";
import type { Connectivity } from "../offline/connectivity.ts";
import { seal, tagOf } from "../offline/crypto.ts";
import { createOwner, type DeviceDb, type KeyRow, openDeviceDb, readOwner } from "../offline/db.ts";
import { buildItem } from "../offline/item-build.ts";
import { createOutbox, type Draft } from "../offline/outbox.ts";
import { createSendWait } from "../offline/send-wait.ts";
import type { ListResult, ScreenRead } from "../offline/sync.ts";
import type { PlaceholderAction } from "../screens/placeholder.tsx";

// ダミーの mode の端末のデータ。本物の端末のデータベースとそろえ方を使い、送り先だけを作り物にする

const USER = "example-user-sub";
const FINGERPRINT = "example-fingerprint";

/** ダミーのセッション。ダミーの送り手の応答と端末のデータの持ち主が同じセッションを指す */
export const DUMMY_SESSION = { userId: USER, fingerprint: FINGERPRINT } as const;
const PROJECT = "prj_example";
const TEAM = "team_example";

// 仮の画面の操作のアイテムの形。操作の形はまだ未定なので、ダミーの送り先が読む対象の ID（id）を持つ作り物の形で組む。
// 仮の画面と一緒に消す（#28 の Task 9）
const standIn = (name: string, item: z.ZodType): OperationDef =>
  defineOperation({
    name,
    features: ["F1"],
    access: "write",
    delegationKind: "run",
    idempotencyKey: OPERATIONS.some((op) => op.name === name && op.idempotencyKey),
    item,
    result: okItem(z.strictObject({ id: z.string() })),
    owner: "#28",
  });
const KEY = { idempotency_key: z.string().optional() };
const STAND_IN_OPS: readonly OperationDef[] = [
  standIn("approvals.answer", z.strictObject({ id: z.string(), comment: z.string(), version: z.number(), material_digest: z.string(), ...KEY })),
  standIn("notices.mark_read", z.strictObject({ id: z.string(), ...KEY })),
  standIn("teams.create", z.strictObject({ id: z.string(), ...KEY })),
];

type ActionBase = { operation: string; targetId: string; projectId: string | null; input: Record<string, unknown>; check?: Record<string, string | number> };

// 確定の件の下書きを、共通の組み立て（item-build.ts の buildItem）で組む。仮の画面の操作が使う
function draftOf(base: ActionBase, clock: Clock): Draft {
  const built = buildItem(
    { operation: base.operation, fields: base.input, ids: { id: base.targetId }, ...(base.check === undefined ? {} : { check: base.check }) },
    { clock, ops: STAND_IN_OPS },
  );
  if (!built.ok) throw new Error(`仮の画面の操作を組めない: ${base.operation}`);
  return { ...base, item: built.item, localId: built.localId, idempotencyKey: built.idempotencyKey };
}

// connection=pending の確定待ちの 1 件。承認の詳細（R6）の見本の先頭の依頼への「承認する」を、画面と同じ組み立てで組む。
// 照合の値は、画面が表示する見本の版と資料の要約値
function seedDraft(clock: Clock): Draft {
  const input = { answer: "approved" };
  const check = { version: SEED_SHOWN.version, material_digest: SEED_SHOWN.material_digest };
  const built = buildItem({ operation: "approvals.answer", fields: input, ids: { approval_id: SEED_SHOWN.approval_id }, check }, { clock });
  if (!built.ok) throw new Error("確定待ちの見本を組めない");
  return {
    operation: "approvals.answer",
    targetId: SEED_SHOWN.approval_id,
    projectId: SEED_SHOWN.project_id,
    input,
    check,
    item: built.item,
    localId: built.localId,
    idempotencyKey: built.idempotencyKey,
  };
}

function action(label: string, base: ActionBase, clock: Clock): PlaceholderAction {
  return { label, operation: base.operation, targetId: base.targetId, draft: () => draftOf(base, clock) };
}

const dummyClock = createClock();
// 承認の答えの下書きの元
const approvalBase = (targetId: string): ActionBase => ({
  operation: "approvals.answer",
  targetId,
  projectId: PROJECT,
  input: { comment: "作り物のコメント" },
  check: { version: 1, material_digest: "example-digest" },
});
const approval = (targetId: string, label: string): PlaceholderAction => action(label, approvalBase(targetId), dummyClock);
const notice = (targetId: string, label: string): PlaceholderAction =>
  action(label, { operation: "notices.mark_read", targetId, projectId: null, input: {} }, dummyClock);

export const DUMMY_ACTIONS: readonly PlaceholderAction[] = [
  approval("apr_example-open", "承認する（受付中）"),
  approval("apr_example-closed", "承認する（受付終了）"),
  approval("apr_example-changed", "承認する（資料が変わった）"),
  notice("ntc_example-1", "通知 1 を既読にする"),
  notice("ntc_example-2", "通知 2 を既読にする"),
  action("チームを作る", { operation: "teams.create", targetId: "team_example-new", projectId: null, input: {} }, dummyClock),
];

// 対象の ID の末尾で、サーバーの今の状態を作り分ける
const REFUSALS: Record<string, string> = { "-closed": "state_mismatch", "-changed": "version_mismatch" };

export type DummyKeys = { db: DeviceDb; keys: KeyRow };

/**
 * 端末のデータベースを開き、鍵を読む（無ければ作る）。ダミーの端末のデータと、ダミーのクライアントの書いた後の記録の暗号化が、
 * この 1 回の結果を共有する。別々に用意すると、初回の起動で両方が鍵の無いことを読み、後の createOwner が ConstraintError で失敗する。
 * 別のタブが先に鍵を作って ConstraintError になったときは、保存済みの鍵を読み直す
 */
export async function prepareDummyKeys(): Promise<DummyKeys> {
  const db = await openDeviceDb({ onClosed: () => {} });
  const found = await readOwner(db);
  if (found !== null) return { db, keys: found };
  try {
    return { db, keys: await createOwner(db, USER) };
  } catch (error) {
    // 例外の型は IndexedDB の実装で違う（ブラウザーは DOMException）ので、名前で見る
    const constraint = error instanceof Error && error.name === "ConstraintError";
    const again = constraint ? await readOwner(db) : null;
    if (again === null) throw error;
    return { db, keys: again };
  }
}

// 仮の画面の操作の名前。この操作の件だけを作り物の送り先へ送る
const STAND_IN_NAMES = new Set(STAND_IN_OPS.map((op) => op.name));
// 書き込みの操作の名前。送った記録（data-nd-sent）に、送った順に対象の ID を残す
const WRITE_NAMES: ReadonlySet<string> = new Set(OPERATIONS.filter((op) => op.access === "write").map((op) => op.name));

// 形の決まった操作のアイテムの対象の ID。名前が _id で終わる文字列の項目のうち、所属先のプロジェクトでない最初の値
function targetIdOf(item: unknown): string {
  const entries = typeof item === "object" && item !== null ? Object.entries(item) : [];
  const found = entries.find(([key, value]) => key.endsWith("_id") && key !== "project_id" && typeof value === "string");
  return (found?.[1] as string | undefined) ?? "";
}

// connection=pending の確定待ちの依頼（承認の詳細の見本の先頭）と、その所属のプロジェクトとチーム
type SeedShown = { approval_id: string; project_id: string; version: number; material_digest: string };
const SEED_SHOWN = (approvalsGet.normal[0] as { item: SeedShown }).item;
const SEED_PROJECT = { id: SEED_SHOWN.project_id, teamId: seedTeamOf(SEED_SHOWN.project_id) };

function seedTeamOf(projectId: string): string {
  const rows = (projectsList.normal[0] as { items: { project_id: string; team_id: string }[] }).items;
  const row = rows.find((r) => r.project_id === projectId);
  if (row === undefined) throw new Error("確定待ちの見本の依頼のプロジェクトが、プロジェクトの一覧の見本に無い");
  return row.team_id;
}

// そろえ方の読み手。見られるプロジェクトとチームは、ダミーの送り手で生成した見本の一覧を読み、仮の画面の操作の対象と、
// connection=pending の確定待ちの依頼の所属を足す（scenario で一覧の見本が空か 404 になっても、置いた確定待ちを保留へ移さない）。
// 見本の一覧が 404 のとき（scenario=notFound）は足したものだけを見られるとし、一時の失敗はそのまま返す（何も消さない）
function dummyReaders(dummySend: ApiSender | undefined): DeviceViewDeps["readers"] {
  const empty: ScreenRead = { kind: "ok", snapshots: [], lists: [], missing: [] };
  const sampled = dummySend === undefined ? null : createReaders(dummySend);
  const withStandIn = <T extends { id: string }>(read: ListResult<T>, standIns: readonly T[]): ListResult<T> => {
    if (read.kind === "denied") return { kind: "ok", items: [...standIns] };
    if (read.kind !== "ok") return read;
    const added = standIns.filter((s) => !read.items.some((item) => item.id === s.id));
    return { ...read, items: [...added, ...read.items] };
  };
  const none = { kind: "ok" as const, items: [] };
  return {
    projects: async (owner) =>
      withStandIn(sampled === null ? none : await sampled.projects(owner), [{ id: PROJECT, teamId: TEAM }, SEED_PROJECT]),
    teams: async (owner) => withStandIn(sampled === null ? none : await sampled.teams(owner), [{ id: TEAM }, { id: SEED_PROJECT.teamId }]),
    transfers: async () => ({ kind: "ok", items: [] }),
    screen: async () => empty,
    lists: async () => empty,
    target: async (owner, item) => (sampled === null ? "temporary" : sampled.target(owner, item)),
  };
}

/**
 * pending は、確定待ちを送れないまま残す。prepared は prepareDummyKeys の結果。dummySend はダミーの送り手（書いた後の記録つき）で、
 * 形の決まった操作の送る列の件と、見られるプロジェクトの読み出しをこれへ回す（#28 の Task 12）
 */
export async function openDummyDevice(
  connectivity: Connectivity,
  pending: boolean,
  prepared: Promise<DummyKeys>,
  dummySend?: ApiSender,
): Promise<DeviceView> {
  const { db, keys } = await prepared;
  await db.put("login", {
    id: "login",
    userTag: keys.ownerTag,
    fingerprintTag: await tagOf(keys.tagKey, FINGERPRINT),
    ...(await seal(keys.key, {})),
  });
  const clock = createClock();
  const session = { userId: USER, fingerprint: FINGERPRINT };
  const owner = { ...session, flagged: () => false };
  // 前に API の時刻を受けた端末にする。無いと、確定待ちは期限を確かめられず送らない
  await createSendWait({ db }).writeApiTime(owner, clock.epochMs());
  const sent: string[] = [];
  const record = () => void (document.documentElement.dataset["ndSent"] = JSON.stringify(sent));
  record();
  const send: ApiSender = async (call) => {
    if (pending) return { kind: "network", owner: session };
    // 仮の画面の操作の件は、アイテムに対象の ID（id）を持つ。形の決まった操作の件（同じ名前の notices.mark_read を含む）は持たない
    const standInCall = STAND_IN_NAMES.has(call.name) && (call.items[0] as { id?: string }).id !== undefined;
    if (dummySend !== undefined && !standInCall && call.name !== "projects.list") {
      if (WRITE_NAMES.has(call.name)) {
        sent.push(...call.items.map(targetIdOf));
        record();
      }
      return dummySend(call);
    }
    const id = (call.items[0] as { id?: string }).id;
    if (call.name !== "projects.list") {
      sent.push(id ?? "");
      record();
    }
    const reason = Object.entries(REFUSALS).find(([suffix]) => id?.endsWith(suffix))?.[1];
    const result = reason === undefined ? { ok: true, item: { id } } : { ok: false, status: 409, reason };
    return {
      kind: "response",
      status: 200,
      result: { ok: true, results: [result] as never },
      retryAfter: null,
      date: new Date(clock.epochMs()).toUTCString(),
      owner: session,
    };
  };

  const channel = new BroadcastChannel("nd-device");
  if (pending && (await db.count("outbox")) === 0) {
    await createOutbox({ db, clock }).enqueue(owner, { ...seedDraft(clock), pressedFloor: clock.epochMs() });
  }
  return createDeviceView({
    db,
    clock,
    perfNow: () => performance.now(),
    owner,
    send,
    readers: dummyReaders(dummySend),
    connectivity,
    document,
    timers: { setInterval: (fn, ms) => window.setInterval(fn, ms), clearInterval: (id) => window.clearInterval(id) },
    channel: {
      post: () => channel.postMessage("changed"),
      subscribe(listener) {
        channel.addEventListener("message", listener);
        return () => channel.removeEventListener("message", listener);
      },
    },
    log: createLogger({ request_id: "-", fn: "web", endpoint: "web" }),
    onAuth: () => {},
    onStale: () => window.location.reload(),
  });
}
