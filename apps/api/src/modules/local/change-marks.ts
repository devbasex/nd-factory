import { readRow } from "@nd-factory/contracts/row-codec";
import { conversationColumn, machineMarkCodec, machineMarkKey, sessionMarkCodec, sessionMarkKey } from "@nd-factory/contracts/rows/local/change-marks";
import { isSelf } from "@nd-factory/core/auth";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { readMachine } from "../machines/rows.ts";
import { hiddenContainers, readContainers } from "./consultations.ts";
import type { LocalDeps } from "./deps.ts";
import { readerOf, touchReadMark } from "./reads.ts";
import { isExpired } from "./rows.ts";

// 変化の印の読み出し（change_marks.get。docs/nd-factory/change-marks.md の「読む操作」「だれに見えるか」）。番号を進めるのは packages/core の change-marks.ts

type Item = { readonly machine_id: Id<"mch">; readonly container_ids?: readonly string[] };

const NOT_FOUND: HandlerOutput = { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
const CONVERSATION_PREFIX = conversationColumn("");
const TOUCHED = Symbol("change_marks.touched");

// 最終閲覧時刻は、何台の PC を指しても、1 つの要求で 1 回だけ書く
async function touchOnce(deps: LocalDeps, ctx: HandlerContext, owner: Id<"usr">): Promise<void> {
  if (!isSelf(ctx.principal) || ctx.requestScope.has(TOUCHED)) return;
  ctx.requestScope.set(TOUCHED, true);
  await touchReadMark(deps, ctx.db, owner, ctx.clock.epochMs(), false);
}

// PC の印の、会話の番号の列。列の名前が決まっていないので、行の形（machineMarkRow）には無い
const conversationsOf = (raw: StoredRow) =>
  Object.entries(raw)
    .flatMap(([column, number]) => (column.startsWith(CONVERSATION_PREFIX) && typeof number === "number" ? [{ container_id: column.slice(CONVERSATION_PREFIX.length), number }] : []))
    .sort((a, b) => (a.container_id < b.container_id ? -1 : 1));

// セッションの印の番号。会話の新しい文を 1 回分遅らせないよう、強整合で読む
async function sessionNumbersOf(db: Db, owner: Id<"usr">, machine_id: Id<"mch">, container_id: string, nowMs: number) {
  const raw = await db.get("local", sessionMarkKey({ machine_id, container_id }), true);
  const read = raw === null ? null : readRow(sessionMarkCodec, raw);
  if (read === null || !read.ok || read.row.user_id !== owner || (read.row.expire_at !== undefined && isExpired(read.row.expire_at, nowMs))) return null;
  const { talk = 0, usage = 0, inputs = 0, cards = 0 } = read.row;
  return { talk, usage, inputs, cards };
}

// 印を見せてよいセッションか。委任には、コンテナの行を読めて、隠すセッションでないものだけを見せる。
// 印を読み終えた後に呼び、隠すセッションを決めてからコンテナの行を読む。逆の順では、間に始まったか消えた隠すセッションの番号が出る
async function shownIn(ctx: HandlerContext, machineId: string): Promise<(containerId: string) => boolean> {
  if (isSelf(ctx.principal)) return () => true;
  const hidden = await hiddenContainers(ctx);
  const readable = new Set<string>((await readContainers(ctx.db, machineId)).map((row) => row.session_id));
  return (containerId) => readable.has(containerId) && !hidden.has(containerId);
}

export function changeMarksGetHandler(deps: LocalDeps): Handler {
  return async (raw, ctx): Promise<HandlerOutput> => {
    const { machine_id, container_ids: opened } = raw as Item;
    const container_ids = opened ?? [];
    const owner = readerOf(ctx.principal);
    if (owner === null) return NOT_FOUND;
    // 会話を開いているページは 2 秒後にまた読むので、結果整合でよい。そのページは、会話の無い PC にも空の container_ids を付ける
    const markRow = await ctx.db.get("local", machineMarkKey({ machine_id }), opened === undefined);
    const mark = markRow === null ? null : readRow(machineMarkCodec, markRow);
    if (markRow === null || mark === null || !mark.ok || mark.row.user_id === undefined) {
      // 持ち主を印から確かめられないので、PC の行で確かめる
      const machine = await readMachine(ctx.db, owner, machine_id);
      if (machine === null || machine.state === "deleted") return NOT_FOUND;
      await touchOnce(deps, ctx, owner);
      const sessions = container_ids.map((container_id) => ({ container_id, numbers: null }));
      return { result: { ok: true, item: { machine_id, state: "unmarked", last_heartbeat_at: null, conversations: [], sessions } }, writes: [] };
    }
    const { row } = mark;
    if (row.user_id !== owner) return NOT_FOUND;
    const nowMs = ctx.clock.epochMs();
    const sessions = await Promise.all(container_ids.map(async (container_id) => ({ container_id, numbers: await sessionNumbersOf(ctx.db, owner, machine_id, container_id, nowMs) })));
    const isShown = await shownIn(ctx, machine_id);
    await touchOnce(deps, ctx, owner);
    const { machines = 0, containers = 0, status = 0, queues = 0, approvals = 0 } = row;
    const item = {
      machine_id,
      state: "marked",
      last_heartbeat_at: row.last_heartbeat_at ?? null,
      ...(isSelf(ctx.principal) ? { numbers: { machines, containers, status, queues, approvals } } : {}),
      // 期限の列がまだ無い印を、期限が無い（null）と取り違えないよう省く
      ...(isSelf(ctx.principal) && row.next_triage_due_at !== undefined ? { next_triage_due_at: row.next_triage_due_at } : {}),
      conversations: conversationsOf(markRow).filter(({ container_id }) => isShown(container_id)),
      sessions: sessions.map(({ container_id, numbers }) => ({ container_id, numbers: isShown(container_id) ? numbers : null })),
    };
    return { result: { ok: true, item }, writes: [] };
  };
}
