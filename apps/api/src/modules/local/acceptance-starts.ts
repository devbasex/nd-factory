import { STOPPED_CONTAINER_STATES, isAcceptanceOrigin, type LocalInputRow } from "@nd-factory/contracts/rows/local";
import { ACCEPTANCE_START_PREFIX, acceptanceStart, acceptanceStartCodec, acceptanceStartKey, type AcceptanceStartRow, type AcceptanceTestRow } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { isSelf } from "@nd-factory/core/auth";
import { cond, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { load, loadAll, type Loaded } from "../projects/rows.ts";
import { isConnectedBrowser } from "./browser-connections.ts";
import { readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { inputWrite, moveTo, openSession, ownSession, readInput, refusesConsultation } from "./inputs.ts";
import { talkOf } from "./queue-asks.ts";
import { isExpired, readSessions } from "./rows.ts";

// 受け入れテストの始めた記録と、「テスト開始」「このテストは要らない」（docs/nd-factory/detail/acceptance-tests.md の「始める」）

/** 記録を残す長さ（秒）。受け入れテストの行と同じ 30 日 */
const START_TTL_SECONDS = 30 * 86_400;

type Delivery = { readonly state: LocalInputRow["state"]; readonly failure: NonNullable<LocalInputRow["failure"]> | null };
export type Started = { readonly row: AcceptanceStartRow; readonly delivery: Delivery };

export const startKeyOf = (github: string, testId: string): string => `${github.toLowerCase()}#${testId}`;

/** 送った文が届いたか。届かないまま文の期限が切れていれば null */
async function deliveryOf(db: Db, row: AcceptanceStartRow, nowMs: number): Promise<Delivery | null> {
  if (row.delivered_at !== null) return { state: "delivered", failure: null };
  const input = await readInput(db, row.machine_id, row.input_id, nowMs);
  return input === null ? null : { state: input.state, failure: input.failure ?? null };
}

/**
 * 今も始めているテストなら、文が届いたかを添えて返す。始めていないものとするのは、記録か文の期限が切れた・始めたセッションが削除された・文を取り下げた・
 * 文が渡る前にセッションが止まった（再開できなかったときを含む）の、どれか
 */
async function startedOf(db: Db, row: AcceptanceStartRow, nowMs: number): Promise<Started | null> {
  if (isExpired(row.expire_at, nowMs)) return null;
  const [container, delivery] = await Promise.all([readContainer(db, row.machine_id, row.session_id), deliveryOf(db, row, nowMs)]);
  if (container === null || delivery === null || delivery.state === "withdrawn") return null;
  return delivery.state === "pending" && STOPPED_CONTAINER_STATES.includes(container.state) ? null : { row, delivery };
}

const loadStarts = (db: Db, userId: string): Promise<Loaded<AcceptanceStartRow>[]> => loadAll<AcceptanceStartRow>(db, acceptanceStartCodec, `USER#${userId}`, ACCEPTANCE_START_PREFIX, "local");

/** 持ち主が始めたテスト。キーは startKeyOf */
export async function readStarts(db: Db, userId: string, nowMs: number): Promise<ReadonlyMap<string, Started>> {
  const read = await Promise.all((await loadStarts(db, userId)).map(({ row }) => startedOf(db, row, nowMs)));
  return new Map(read.flatMap((started) => (started === null ? [] : [[startKeyOf(started.row.github, started.row.test_id), started] as const])));
}

/** 会話に渡った文の行から、始めた記録に届いた時刻を書く。文の行は 24 時間で消えるので、記録にも残す */
export async function acceptanceDeliveredWrites(db: Db, userId: Id<"usr">, delivered: readonly LocalInputRow[], nowMs: number): Promise<TransactItem[]> {
  const inputIds = new Set(delivered.filter(({ origin }) => isAcceptanceOrigin(origin)).map(({ input_id }) => input_id as string));
  if (inputIds.size === 0) return [];
  return (await loadStarts(db, userId))
    .filter(({ row }) => inputIds.has(row.input_id))
    .map((read) => replaceRead({ table: "local", codec: acceptanceStartCodec, read, next: { ...read.row, delivered_at: new Date(nowMs).toISOString() }, onConflict: "fail" }));
}

/** そのセッションの一覧から外れたテストの、始めた記録を消す。ほかのセッションで始めた記録は残す */
export async function deleteStarts(db: Db, userId: string, sessionId: string, github: string, isGone: (testId: string) => boolean): Promise<void> {
  const gone = (await loadStarts(db, userId)).filter(({ row }) => row.session_id === sessionId && row.github.toLowerCase() === github.toLowerCase() && isGone(row.test_id));
  // 読んだ後に始め直した記録は消さない
  for (const { row } of gone) await writeAtomically(db, [{ table: "local", op: "delete", key: acceptanceStartKey(row), condition: cond.eq("start_id", row.start_id), onConflict: "fail" }]);
}

// ---- 送る文 ----

const OS_NAMES = { macos: "macOS", windows: "Windows", linux: "Linux", chromeos: "ChromeOS", ios: "iOS", android: "Android" } as const;
const PLACE_NAMES = { phone: "スマートフォン", pc_browser: "PC のブラウザー", os_device: "特定の OS の実機", permission: "権限の要る設定", occasion: "場面が来たとき" } as const;
const DEVICE_NAMES = { phone: "スマートフォン", tablet: "タブレット", pc: "PC", unknown: "端末の種類は分からない" } as const;

type StartFacts = Pick<AcceptanceStartRow, "kind" | "required" | "actual" | "substituted" | "same_chrome">;

const requiredText = ({ place, os, note }: StartFacts["required"]): string => [PLACE_NAMES[place], ...(os === null ? [] : [OS_NAMES[os]]), ...(note === null ? [] : [note])].join("・");
const actualText = ({ device, os, browser }: StartFacts["actual"]): string => `${os === null ? "OS は分からない" : OS_NAMES[os]} の ${browser ?? "ブラウザー（種類は分からない）"}（${DEVICE_NAMES[device]}）`;

const HOW_TO_TEST = `進め方:
1. 今の作業は止めず、並べて進める
2. AI ができる手順は、先に全部済ませる。元に戻せない操作は、人の番に残す
3. 人の番になったら、行の ID を付けた検証依頼を ndf ask で出し、開く URL と、することを書く
4. PC の Chrome につながっていて、今のブラウザーがその Chrome なら、続きのページを前面に出す
5. OK かだめかは、人だけが答える`;

const HOW_TO_DROP = `進め方:
1. 今の作業は止めず、並べて進める
2. Issue からこのテストの行を外し、利用者が「このテストは要らない」を押したことを、理由として Issue に残す
3. テストは始めない`;

/**
 * オーガナイザーへ送る文（docs/nd-factory/human-checks.md の「送る文」）。頭の 1 行は nd ランタイムが付ける。
 * 1 つの欄が 2,000 文字まであり、文 1 つの上限（INPUT_ANSWER_MAX）を超えうるので、手順の欄ごとに分けて返す。nd ランタイムが改行でつなぐ
 */
function startText(test: AcceptanceTestRow, start: StartFacts): string[] {
  const cut = (field: AcceptanceTestRow["truncated"][number]): string => (test.truncated.includes(field) ? `（長いので途中まで。続きは ${test.url}）` : "");
  const target = `- テスト: ${test.check}${cut("check")}（${test.github} #${test.issue}、行の ID ${test.test_id}）`;
  if (start.kind === "drop") return [`次の受け入れテストは要らないので、行を外してください。\n${target}`, HOW_TO_DROP];
  const head = `受け入れテストを始めてください。\n${target}`;
  const environment = [
    `- 要る環境: ${requiredText(start.required)}。今のブラウザー: ${actualText(start.actual)}${start.substituted ? "（実機の代わりに、この環境で行う）" : ""}`,
    `- 今のブラウザーは、このセッションにつないでいる PC の Chrome と${start.same_chrome ? "同じ" : "同じではない（つないでいないか、見分けられないときを含む）"}`,
    HOW_TO_TEST,
  ].join("\n");
  if (test.document !== null) return [head, `- 手順書: ${test.document.path}${test.document.heading === null ? "" : `「${test.document.heading}」`}\n${environment}`];
  if (test.steps === null) return [head, `- 手順書: 無い。先に作る\n${environment}`];
  const { open, do: todo, expect } = test.steps;
  return [head, `- 手順書:\n  - 開く所: ${open}${cut("open")}`, `  - すること: ${todo}${cut("do")}`, `  - よい状態: ${expect}${cut("expect")}\n${environment}`];
}

// ---- 始める ----

type StartItem = Pick<AcceptanceStartRow, "session_id" | "machine_id" | "github" | "test_id" | "kind" | "actual" | "substituted"> & { readonly local_browser_id: string | null; readonly replace_start_id?: string };
/** セッションの一覧に出ている行を引く */
type ListedTestReader = (db: Db, item: Pick<StartItem, "machine_id" | "session_id" | "github" | "test_id">, nowMs: number) => Promise<AcceptanceTestRow | null>;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const resultOf = (row: AcceptanceStartRow, delivery: Delivery): HandlerOutput["result"] => ({ ok: true, item: { started: acceptanceStart.strip().parse(row), delivery } });

/** 送り直してよいか。見ていた記録が今のもので、文が届いたか、届かなかったときだけ。渡している途中に送り直すと、文が 2 つになる */
const isResendable = ({ row, delivery }: Started, startId: string | undefined): boolean => row.start_id === startId && (delivery.state === "delivered" || delivery.state === "failed");

/** 会話へ文を送れるセッションか。再開の途中でも、会話が戻ると届くので受ける */
async function openOrganizer(deps: LocalDeps, ctx: HandlerContext, item: StartItem) {
  const container = await readContainer(ctx.db, item.machine_id, item.session_id);
  if (container === null) return { ok: false, refused: NOT_FOUND } as const;
  if (container.state === "stopping" || STOPPED_CONTAINER_STATES.includes(container.state)) return { ok: false, refused: refuse(409, "session_not_running") } as const;
  const conversation = talkOf(container, await readSessions(ctx.db, item.machine_id as Id<"mch">, (id) => id === container.session_id), ctx.clock.epochMs());
  if (conversation === null) return { ok: false, refused: refuse(409, "no_organizer") } as const;
  const open = await openSession({ machine_id: item.machine_id, container_id: conversation.container_id, session_id: conversation.session_id }, ctx);
  if (!open.ok) return { ok: false, refused: { result: open.result, writes: [] } } as const;
  if (await refusesConsultation(deps, ctx, open)) return { ok: false, refused: refuse(409, "repository_not_private") } as const;
  return { ok: true, open } as const;
}

/** 前の記録の、まだ渡していない文を取り下げる。止まったセッションに残った文が、後の再開で届いて、同じテストが 2 つのセッションで始まるのを防ぐ */
async function withdrawBefore(ctx: HandlerContext, read: Loaded<AcceptanceStartRow> | null): Promise<TransactItem[]> {
  const input = read === null ? null : await readInput(ctx.db, read.row.machine_id, read.row.input_id, ctx.clock.epochMs());
  return input?.state === "pending" ? [moveTo(input, { state: "withdrawn" }, "rebuild")] : [];
}

export const acceptanceStartHandler =
  (deps: LocalDeps, listedTest: ListedTestReader): Handler =>
  async (raw, ctx) => {
    const item = raw as StartItem;
    const own = isSelf(ctx.principal) ? await ownSession(ctx, item) : null;
    if (own === null) return NOT_FOUND;
    const nowMs = ctx.clock.epochMs();
    const user_id = own.machine.user_id;
    const test = await listedTest(ctx.db, item, nowMs);
    if (test === null) return NOT_FOUND;
    const read = await load<AcceptanceStartRow>(ctx.db, acceptanceStartCodec, acceptanceStartKey({ user_id, github: test.github, test_id: test.test_id }), "local");
    const started = read === null ? null : await startedOf(ctx.db, read.row, nowMs);
    if (started !== null && !isResendable(started, item.replace_start_id)) return { result: resultOf(started.row, started.delivery), writes: [] };
    // 一度オーガナイザーに届いたテストは、後から AI の確認が足されても、送り直せる
    if (test.waiting !== null && started?.delivery.state !== "delivered") return refuse(409, "acceptance_test_waiting");
    const organizer = await openOrganizer(deps, ctx, item);
    if (!organizer.ok) return organizer.refused;

    const facts = { kind: item.kind, required: test.environment, actual: item.actual, substituted: item.substituted, same_chrome: await isConnectedBrowser(deps, ctx.db, test, item.local_browser_id, nowMs) };
    const input = await inputWrite(ctx, organizer.open, { question_id: null, answers: startText(test, facts), origin: item.kind === "test" ? "acceptance_start" : "acceptance_drop" });
    const row = {
      version: 1,
      user_id,
      github: test.github,
      test_id: test.test_id,
      start_id: newIdempotencyKey(ctx.clock),
      machine_id: test.machine_id,
      session_id: test.session_id,
      ...facts,
      requested_at: ctx.clock.iso(),
      input_id: input.inputId,
      delivered_at: null,
      expire_at: Math.floor(nowMs / 1000) + START_TTL_SECONDS,
    };
    const next = rowToCreate(acceptanceStartCodec, row);
    // 並んで押された 2 つは片方だけが通り、もう片方は組み直して、通った方の記録を返す
    const record: TransactItem =
      read === null ? putIfAbsent({ table: "local", item: next, onConflict: "rebuild" }) : replaceRead({ table: "local", codec: acceptanceStartCodec, read, next: { ...read.row, ...row }, onConflict: "rebuild" });
    return { result: resultOf(next as unknown as AcceptanceStartRow, { state: "pending", failure: null }), writes: [record, input.write, ...(await withdrawBefore(ctx, read))] };
  };
