import approvalsGet from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import projectsList from "@nd-factory/contracts/generated/dummy/projects.list.json";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { type Clock, createClock } from "@nd-factory/core/clock";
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

// ダミーの mode の端末のデータ。本物の端末のデータベースとそろえ方を使い、送り先だけを作り物にする

const USER = "example-user-sub";
const FINGERPRINT = "example-fingerprint";

/** ダミーのセッション。ダミーの送り手の応答と端末のデータの持ち主が同じセッションを指す */
export const DUMMY_SESSION = { userId: USER, fingerprint: FINGERPRINT } as const;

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

// そろえ方の読み手。見られるプロジェクトとチームは、ダミーの送り手で生成した見本の一覧を読み、
// connection=pending の確定待ちの依頼の所属を足す（scenario で一覧の見本が空か 404 になっても、置いた確定待ちを保留へ移さない）。
// 見本の一覧が 404 のとき（scenario=notFound）は足したものだけを見られるとし、一時の失敗はそのまま返す（何も消さない）
function dummyReaders(dummySend: ApiSender): DeviceViewDeps["readers"] {
  const empty: ScreenRead = { kind: "ok", snapshots: [], lists: [], missing: [] };
  const sampled = createReaders(dummySend);
  const withSeed = <T extends { id: string }>(read: ListResult<T>, seeds: readonly T[]): ListResult<T> => {
    if (read.kind === "denied") return { kind: "ok", items: [...seeds] };
    if (read.kind !== "ok") return read;
    const added = seeds.filter((s) => !read.items.some((item) => item.id === s.id));
    return { ...read, items: [...added, ...read.items] };
  };
  return {
    projects: async (owner) => withSeed(await sampled.projects(owner), [SEED_PROJECT]),
    teams: async (owner) => withSeed(await sampled.teams(owner), [{ id: SEED_PROJECT.teamId }]),
    transfers: async () => ({ kind: "ok", items: [] }),
    screen: async () => empty,
    lists: async () => empty,
    target: (owner, item) => sampled.target(owner, item),
  };
}

/**
 * pending は、確定待ちを送れないまま残す。prepared は prepareDummyKeys の結果。dummySend はダミーの送り手（書いた後の記録つき）で、
 * 送る列の件と、見られるプロジェクトの読み出しをこれへ回す（#28 の Task 12）
 */
export async function openDummyDevice(
  connectivity: Connectivity,
  pending: boolean,
  prepared: Promise<DummyKeys>,
  dummySend: ApiSender,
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
    if (call.name !== "projects.list") {
      if (WRITE_NAMES.has(call.name)) {
        sent.push(...call.items.map(targetIdOf));
        record();
      }
      return dummySend(call);
    }
    // そろえ方のプロジェクトの読み出しは、見本の一覧の scenario に左右されないよう、作り物の成功で答える
    return {
      kind: "response",
      status: 200,
      result: { ok: true, results: [{ ok: true, item: {} }] as never },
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
