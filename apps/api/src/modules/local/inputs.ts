import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import { INPUT_BATCH_MAX, inputResultsRequest, inputsRequest, type InputResult, type MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { readRow } from "@nd-factory/contracts/row-codec";
import { acceptsScreenInput, type InputImage, isAcceptanceOrigin, isPausedContainer, isSessionContainer, localInputCodec, localInputWithImagesCodec, type LocalInputRow, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { parseBuiltinCommand } from "@nd-factory/contracts/session-commands";
import { isNoReplyNotice } from "@nd-factory/contracts/triage";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { isSelf } from "@nd-factory/core/auth";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { newId, parseId, type Id } from "@nd-factory/core/ids";
import { mayExist, readingOf } from "@nd-factory/core/reading";
import { supportsFeature } from "../machines/features.ts";
import { record } from "../machines/registry.ts";
import type { Machine } from "../machines/machine-form.ts";
import { ownerNameColumn, readMachine } from "../machines/rows.ts";
import type { LocalDeps } from "./index.ts";
import { hiddenContainers, readContainers } from "./consultations.ts";
import type { Conversation } from "./conversation-form.ts";
import { holdImages, type ImageStore, imagesForInput, imagesForMachine, removeImages } from "./input-images.ts";
import { missionSender } from "./missions.ts";
import { activeAge, pausedSessions } from "./session-pauses.ts";
import { isExpired, isPcConversation, readCommands, readInput, readSession } from "./rows.ts";
import { readsOwnLocal } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";

// 手元の入力（フロントからの、問いへの答え #400・会話の文 #401・応答の停止 #765）。持ち主の 4 つの操作と、エンドポイント machine の 2 つの経路の部品。
// 作る・取り下げるのはマシンの持ち主本人のログインと、そのミッションの証明だけ（I31。委任は操作の印 human_only で認可が断つ）。ミッションの証明の文には、送り元のセッションの印を必ず付ける。答えと文はログに出さない

// 渡す前の入力を捨てるまで（秒）。手元の hook が答えを待つ長さと同じ
export const INPUT_TTL_SECONDS = 86_400;

// 一時停止中のセッションへの入力を捨てるまで（秒）。長く一時停止しても、再開したときに渡せるようにする（docs/nd-factory/session-pause.md の「文と答え」）
const PAUSED_INPUT_TTL_SECONDS = 30 * 86_400;

// 入力・指示を残してからこの間だけ、フロントが読むたびにマシンを起こす（ミリ秒）。後はハートビートの応答が知らせる。
// 会話の文は長く待つことがあり、起こし続けると会話ログの送信が後回しになる。コンテナ・開発コンテナ・NDF の認証の指示も同じ長さを使う
export const WAKE_WINDOW_MS = 10_000;

// 応答の停止を PC へ渡す長さ（ミリ秒）。後から渡すと、次の応答を止めてしまう。PC が入力に気づくまで長くて 70 秒かかるので、それより少し長くする
const INTERRUPT_WINDOW_MS = 90_000;

// 一時停止の 1 つのトランザクションで期限を延ばす入力の数の上限（DynamoDB の 1 回の上限 100 件に収める）
const KEPT_INPUTS_MAX = 50;

const NOT_FOUND = { ok: false, status: 404, reason: "not_found" } as const;
const ALREADY_DELIVERED = { ok: false, status: 409, reason: "already_delivered" } as const;
const INPUT_CLOSED = { ok: false, status: 409, reason: "input_closed" } as const;

const keyOf = (machineId: string, inputId: string): { pk: string; sk: string } => ({ pk: `MACHINE#${machineId}`, sk: `INPUT#${inputId}` });

// 利用者のマシン。ほかの人のマシン・無いマシン・登録を解除したマシンは null
async function machineOf(db: Db, userId: Id<"usr">, value: unknown, consistent = true): Promise<Machine | null> {
  const machineId = parseId("mch", String(value));
  const machine = machineId === null ? null : await readMachine(db, userId, machineId, consistent);
  return machine === null || machine.state === "deleted" ? null : machine;
}

// 呼んだ人のマシン。会話とセッションの読み出しが使い、範囲に手元のマシンを選んだ委任も通す
export async function ownMachine(ctx: HandlerContext, value: unknown): Promise<Machine | null> {
  return readsOwnLocal(ctx.principal) ? await machineOf(ctx.db, ctx.principal.userId, value) : null;
}

// ownMachine と同じ。マシンの行（大きい）を結果整合で読む（単位が半分になる）。短い間隔で読み直す一覧だけが使う
export async function ownMachineLoosely(ctx: HandlerContext, value: string): Promise<Machine | null> {
  return readsOwnLocal(ctx.principal) ? await machineOf(ctx.db, ctx.principal.userId, value, false) : null;
}

const SHARED_MACHINES = Symbol("local.shared_machines");

// ownMachine と同じ。1 回の要求の要素どうしで、同じマシンの行（大きい）を 1 回だけ読む。読むだけの操作が使う（書く操作は、確定をやり直すたびに読み直す）
export async function sharedOwnMachine(ctx: HandlerContext, value: string): Promise<Machine | null> {
  const shared = (ctx.requestScope.get(SHARED_MACHINES) ?? new Map()) as Map<string, Promise<Machine | null>>;
  ctx.requestScope.set(SHARED_MACHINES, shared);
  const machine = shared.get(value) ?? ownMachine(ctx, value);
  shared.set(value, machine);
  return await machine;
}

// 持ち主本人（ログインとミッションの証明）のマシン。委任からは、読むことも含めて断つ。ほかの人には在ることも 404 で隠す
export async function ownerMachine(ctx: HandlerContext, value: unknown): Promise<Machine | null> {
  return isSelf(ctx.principal) ? await machineOf(ctx.db, ctx.principal.userId, value) : null;
}

// 呼んだ人のマシンの、この主体に見せてよいセッション 1 つ。ownMachine が null のときと、ID の形が違うか見せないセッションは null（I36）。machineOfCaller は、マシンの読み方
export async function ownSession(ctx: HandlerContext, item: { readonly machine_id: string; readonly session_id: string }, machineOfCaller: (ctx: HandlerContext, value: string) => Promise<MachineRow | null> = ownMachine): Promise<{ machine: MachineRow; sessionId: Id<"ses"> } | null> {
  const machine = await machineOfCaller(ctx, item.machine_id);
  const sessionId = parseId("ses", item.session_id);
  if (machine === null || sessionId === null || (await hiddenContainers(ctx)).has(sessionId)) return null;
  return { machine, sessionId };
}

// マシンの入力を、作った順（入力の ID の順）に読む。TTL を過ぎてまだ消えていない行は除く。強整合で読み、consistent を偽にするのは、短い間隔で読み直す表示だけ
export async function readInputs(db: Db, machineId: string, nowMs: number, consistent = true): Promise<LocalInputRow[]> {
  const rows: LocalInputRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: `MACHINE#${machineId}` }, sort: { column: "sk", op: "begins_with", value: "INPUT#" } }, { consistent, startKey });
    for (const raw of page.items) {
      const read = readRow(localInputCodec, raw);
      if (read.ok && !isExpired(read.row.expire_at, nowMs) && !isPcConversation(read.row)) rows.push(read.row);
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return rows;
}

// 渡す長さを過ぎた、渡していない応答の停止か。一時停止の間は応答も進まないので、数えない
const isMissedInterrupt = (row: LocalInputRow, session: SessionContainerRow | undefined, nowMs: number): boolean => row.interrupt === true && row.state === "pending" && !(session !== undefined && isPausedContainer(session)) && activeAge(row, session, nowMs) > INTERRUPT_WINDOW_MS;

const expiryAfter = (nowMs: number, seconds: number): number => Math.floor(nowMs / 1000) + seconds;

/** 一時停止のために、ふだんより長く待たせる入力か */
export const isHeldLong = ({ created_at, expire_at }: Pick<LocalInputRow, "created_at" | "expire_at">): boolean => expire_at * 1000 - Date.parse(created_at) > INPUT_TTL_SECONDS * 1000;

const isOpenInput = (row: LocalInputRow): boolean => row.state === "pending" || row.state === "claimed";

// 残っている入力の画像を、延ばした期限まで残す。写す間に終わった入力の写しは、終わりの片付けの後に置いたかもしれないので消す
async function keepImages(db: Db, store: ImageStore, row: LocalInputRow, nowMs: number): Promise<void> {
  if (row.images === undefined) return;
  const [held] = await Promise.allSettled([holdImages(store, row)]);
  const now = await readInput(db, row.machine_id, row.input_id, nowMs);
  if (now === null || !isOpenInput(now)) await removeImages(store, [row]);
  else if (held.status === "rejected") throw held.reason;
}

/** 一時停止するセッションの、まだ終わっていない入力の画像を残し、期限を延ばす書き込みを返す。並んで終わった入力は、書かずに指示ごとやり直す */
export async function keepInputs(db: Db, store: ImageStore | undefined, { machine_id, session_id }: Pick<SessionContainerRow, "machine_id" | "session_id">, nowMs: number): Promise<TransactItem[]> {
  const held = (await readInputs(db, machine_id, nowMs)).filter((row) => row.container_id === session_id && isOpenInput(row)).slice(-KEPT_INPUTS_MAX);
  if (store !== undefined) await Promise.all(held.map((row) => keepImages(db, store, row, nowMs)));
  return held.map((row) => ({
    table: "local",
    op: "update",
    key: keyOf(row.machine_id, row.input_id),
    update: [{ kind: "set", path: "expire_at", value: expiryAfter(nowMs, PAUSED_INPUT_TTL_SECONDS) }, { kind: "increment", path: "version", by: 1 }],
    condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
    onConflict: "rebuild",
  }));
}

// 渡した列だけを書き換える書き込み。undefined の列は変えない。読んだ版を条件にするので、並んだ 2 つの確定の片方だけが通る（I35）
export const patchInput = (row: LocalInputRow, patch: Partial<Pick<LocalInputRow, "state" | "failure" | "dismissed">>, onConflict: TransactItem["onConflict"]): TransactItem => ({
  table: "local",
  op: "update",
  key: keyOf(row.machine_id, row.input_id),
  update: [
    ...Object.entries(patch).flatMap(([path, value]) => (value === undefined ? [] : [{ kind: "set" as const, path, value }])),
    { kind: "increment", path: "version", by: 1 },
  ],
  condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
  onConflict,
});

// 状態を移す書き込み
export const moveTo = (row: LocalInputRow, { state, failure }: Pick<LocalInputRow, "state" | "failure">, onConflict: TransactItem["onConflict"]): TransactItem => patchInput(row, { state, failure }, onConflict);

// 会話 1 つの入力を返す。本人が読み、作ったばかりの渡す前の入力があれば、そのマシンを起こす（古いものは、ハートビートの応答が知らせる）。
// 作る操作の中では確定の前にしか起こせず、nd ランタイムが先に読んで取りこぼすため、フロントが作った直後に読むここで起こす
export function localInputsListHandler(deps: LocalDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const body = record(item);
    const machine = await ownMachine(ctx, body["machine_id"]);
    if (machine === null) return { result: NOT_FOUND, writes: [] };
    if ((await hiddenContainers(ctx)).has(String(body["container_id"]))) return { result: NOT_FOUND, writes: [] };
    const nowMs = ctx.clock.epochMs();
    const rows = (await readInputs(ctx.db, machine.machine_id, nowMs)).filter((row) => row.container_id === body["container_id"] && row.session_id === body["session_id"]);
    if (isSelf(ctx.principal) && rows.some((row) => row.state === "pending" && nowMs - Date.parse(row.created_at) < WAKE_WINDOW_MS)) {
      await wakeMachines(deps, ctx.db, ctx.principal.userId, { type: "input", machineId: machine.machine_id });
    }
    const session = rows.some((row) => row.interrupt === true && row.state === "pending") ? (await readContainers(ctx.db, machine.machine_id)).find((row) => row.session_id === body["container_id"]) : undefined;
    const items = rows.map((row) => {
      const { input_id, question_id, answers, images, interrupt, message_id, origin, from_session, state, failure, created_at } = row;
      return { input_id, question_id, answers, ...(images === undefined ? {} : { images: images.map(({ image_id, type, bytes }) => ({ image_id, type, bytes })) }), ...(interrupt === undefined ? {} : { interrupt }), ...(message_id === undefined ? {} : { message_id }), ...(origin === undefined ? {} : { origin }), ...(from_session === undefined ? {} : { from_short_id: from_session.short_id }), state: isMissedInterrupt(row, session, nowMs) ? "withdrawn" : state, ...(failure === undefined ? {} : { failure }), created_at };
    });
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };
}

type SessionInput = Pick<LocalInputRow, "question_id" | "answers" | "interrupt" | "message_id" | "command" | "images" | "origin" | "from_session">;
type Refused = { readonly ok: false; readonly result: HandlerOutput["result"] };
type OpenSession = { readonly ok: true; readonly machine: MachineRow; readonly session: Conversation };
const refuse = (status: number, reason: string): Refused => ({ ok: false, result: { ok: false, status, reason } });

// フロントから書いてよい会話か。持ち主本人の、フロントから送ることを PC で許している、読むだけでない会話
export async function openSession(item: unknown, ctx: HandlerContext): Promise<OpenSession | Refused> {
  const body = record(item);
  const machine = await ownMachine(ctx, body["machine_id"]);
  if (machine === null) return { ok: false, result: NOT_FOUND };
  const session = await readSession(ctx.db, machine.machine_id as Id<"mch">, String(body["container_id"]), String(body["session_id"]), null);
  if (session === null || isExpired(session.expire_at, ctx.clock.epochMs())) return { ok: false, result: NOT_FOUND };
  if (session.role !== "organizer") return refuse(403, "local_readonly");
  // 開発コンテナは PC の Docker まで操作できることがあるので、持ち主が PC で許すまで受けない（dev-containers.md の「開発コンテナの守り」）
  if (!acceptsScreenInput(machine, session.container_id)) return refuse(409, "local_machine_read_only");
  return { ok: true, machine, session };
}

// 画像を受け取れるマシンの置き場。受け取れない版の nd ランタイムか、置き場の無い設置なら null
const imageStoreOf = (deps: LocalDeps, machine: MachineRow): ImageStore | null => (supportsFeature(machine, "images") ? (deps.images ?? null) : null);

/** 画像を添えた文を送れる会話か。送れれば、画像の置き場を添えて返す */
export async function checkImageSession(deps: LocalDeps, item: unknown, ctx: HandlerContext): Promise<(OpenSession & { readonly store: ImageStore }) | Refused> {
  const open = await openSession(item, ctx);
  if (!open.ok) return open;
  const store = imageStoreOf(deps, open.machine);
  return store === null ? refuse(409, "images_unsupported") : { ...open, store };
}

/** 会話 1 つへの入力の行の書き込み */
export async function inputWrite(ctx: HandlerContext, { machine, session }: OpenSession, input: SessionInput): Promise<{ readonly inputId: Id<"inp">; readonly write: TransactItem; readonly isHeld: boolean }> {
  const inputId = newId("inp", ctx.clock);
  const isHeld = (await pausedSessions(ctx.db, machine.machine_id)).has(session.container_id);
  const row = rowToCreate(input.images === undefined ? localInputCodec : localInputWithImagesCodec, {
    version: 1,
    machine_id: machine.machine_id,
    input_id: inputId,
    container_id: session.container_id,
    session_id: session.session_id,
    ...input,
    ...(input.question_id === null && input.interrupt !== true && input.from_session === undefined ? await ownerNameColumn(ctx.db, machine.user_id as Id<"usr">) : {}),
    state: "pending",
    created_at: ctx.clock.iso(),
    expire_at: expiryAfter(ctx.clock.epochMs(), isHeld ? PAUSED_INPUT_TTL_SECONDS : INPUT_TTL_SECONDS),
  });
  return { inputId, write: putIfAbsent({ table: "local", item: row, onConflict: "fail" }), isHeld };
}

// 会話 1 つへの入力の行を作り、その ID を返す。一時停止の間の文の画像は、確定の前に残す（後にすると、残せなかったときに画像だけを黙って失う）
async function createInput(ctx: HandlerContext, open: OpenSession, input: SessionInput, store?: ImageStore): Promise<HandlerOutput> {
  const { inputId, write, isHeld } = await inputWrite(ctx, open, input);
  if (isHeld && store !== undefined) await holdImages(store, { machine_id: open.machine.machine_id, images: input.images });
  return { result: { ok: true, item: { input_id: inputId } }, writes: [write] };
}

// 文に添える画像を、置き場と、マシンのほかの入力と照らす
async function inputImagesOf(deps: LocalDeps, ctx: HandlerContext, machine: MachineRow, imageIds: readonly string[]): Promise<{ readonly ok: true; readonly images: InputImage[] } | Refused> {
  const store = imageStoreOf(deps, machine);
  if (store === null) return refuse(409, "images_unsupported");
  const used = new Set((await readInputs(ctx.db, machine.machine_id, ctx.clock.epochMs())).flatMap((row) => (row.images ?? []).map(({ image_id }) => image_id as string)));
  const images = await imagesForInput(store, machine.machine_id, imageIds, used);
  return images === null ? refuse(409, "image_mismatch") : { ok: true, images };
}

// 人が書いた文が許す命令の形で、その会話の nd ランタイムが打てると知らせた命令（commands.builtins）か。ほかの / の文と ! の文は、ふつうの文として渡す
const isAllowedCommand = async (ctx: HandlerContext, session: Conversation, answers: readonly string[]): Promise<boolean> => {
  const parsed = answers.length === 1 ? parseBuiltinCommand(answers[0] ?? "") : null;
  if (parsed === null || !isSessionContainer(session.container_id)) return false;
  return (await readCommands(ctx.db, session, ctx.clock.epochMs()))?.builtins.includes(parsed.command) === true;
};

// 受けた入力の欄。画像は会話の文にだけ添えられる。答えが空でよいのは、画像だけの文。形が違えば null
type InputFields = { readonly questionId: string | null; readonly answers: string[]; readonly imageIds: string[]; readonly withOrigin: Pick<SessionInput, "origin" | "from_session"> };
const inputFieldsOf = (item: unknown): InputFields | null => {
  const body = record(item);
  const questionId = body["question_id"] === null ? null : String(body["question_id"]);
  const answers = body["answers"] as string[];
  const imageIds = (body["images"] ?? []) as string[];
  if (questionId === null ? answers.length === 0 && imageIds.length === 0 : answers.length === 0 || imageIds.length > 0) return null;
  // 出所は会話の文にだけ持たせる。問いへの答えは人の答えなので付けない
  const origin = questionId === null ? (body["origin"] as LocalInputRow["origin"]) : undefined;
  return { questionId, answers, imageIds, withOrigin: origin === undefined ? {} : { origin } };
};

// 画像の無い入力。命令の印は、出所の無い会話の文が許す命令の形のときだけ付ける
const textInputOf = async (ctx: HandlerContext, { questionId, answers, withOrigin }: InputFields, session: Conversation): Promise<SessionInput> => ({
  question_id: questionId,
  answers,
  ...withOrigin,
  ...(questionId === null && withOrigin.origin === undefined && (await isAllowedCommand(ctx, session, answers)) ? { command: true as const } : {}),
});

// 開いている問いへの答えか、会話の文を作る。問いが開いているかは最後のハートビートの値で見て、渡す時点で手元の側がもう一度確かめる
export function localInputsCreateHandler(deps: LocalDeps): Handler {
  return async (item, ctx) => {
    const given = inputFieldsOf(item);
    if (given === null) return { result: { ok: false, status: 400, reason: "item_invalid" }, writes: [] };
    // 問いへの答えは、ミッションの証明では認可が断つ。開発者モードの接続の AI の答えは、本人の答えとして渡す
    const sender = given.questionId === null ? await missionSender(ctx) : {};
    if (sender === null) return { result: NOT_FOUND, writes: [] };
    const fields = { ...given, withOrigin: { ...given.withOrigin, ...sender } };
    const open = await openSession(item, ctx);
    if (!open.ok) return { result: open.result, writes: [] };
    if (fields.questionId !== null && open.session.open_questions?.includes(fields.questionId) !== true) return { result: { ok: false, status: 409, reason: "question_closed" }, writes: [] };
    const feature = record(item)["feature"] as MessageFeature | undefined;
    const used = feature === undefined ? {} : { auditFeature: feature };
    if (fields.imageIds.length === 0) return { ...(await createInput(ctx, open, await textInputOf(ctx, fields, open.session))), ...used };
    const checked = await inputImagesOf(deps, ctx, open.machine, fields.imageIds);
    return checked.ok ? { ...(await createInput(ctx, open, { question_id: null, answers: fields.answers, images: checked.images, ...fields.withOrigin }, deps.images)), ...used } : { result: checked.result, writes: [] };
  };
}

// 今の応答を止める入力を作る。相談のセッションでも、いつでも受ける。応答がもう終わっていたかは、渡す時点で手元の側が確かめる。
// message_id があれば、その文の取り消しを兼ねる。会話に渡ったかは手元の側だけが分かるので、文を外すか応答を止めるかも手元の側が決める
export function localInputsInterruptHandler(deps: LocalDeps): Handler {
  return async (item, ctx) => {
    const open = await openSession(item, ctx);
    if (!open.ok) return { result: open.result, writes: [] };
    const stop: SessionInput = { question_id: null, answers: [], interrupt: true };
    const messageId = parseId("inp", String(record(item)["message_id"]));
    if (messageId === null) return await createInput(ctx, open, stop);
    const message = await readInput(ctx.db, open.machine.machine_id, messageId, ctx.clock.epochMs());
    // 中継が会話を切り替えると文と今の会話の ID が違うので、コンテナで照らす
    if (message === null || message.container_id !== open.session.container_id) return { result: NOT_FOUND, writes: [] };
    if (message.question_id !== null || message.interrupt === true || message.state === "failed" || message.state === "withdrawn") return { result: INPUT_CLOSED, writes: [] };
    if (message.state === "pending") return withdrawn(deps, message);
    return supportsFeature(open.machine, "message_cancel") ? await createInput(ctx, open, { ...stop, message_id: messageId }) : { result: ALREADY_DELIVERED, writes: [] };
  };
}

const withdrawn = (deps: LocalDeps, row: LocalInputRow): HandlerOutput => ({
  result: { ok: true, item: { input_id: row.input_id } },
  writes: [moveTo(row, { state: "withdrawn" }, "state_mismatch")],
  conflicts: [{ result: ALREADY_DELIVERED }],
  afterCommit: () => removeImages(deps.images, [row]),
});

// 渡す前の入力を取り下げる。渡せなかった会話の文も、フロントから消せるように同じ状態へ移す
export function localInputsWithdrawHandler(deps: LocalDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const body = record(item);
    const machine = await ownMachine(ctx, body["machine_id"]);
    const row = machine === null ? null : await readInput(ctx.db, machine.machine_id, String(body["input_id"]), ctx.clock.epochMs());
    if (row === null) return { result: NOT_FOUND, writes: [] };
    if (row.state === "claimed" || row.state === "delivered") return { result: ALREADY_DELIVERED, writes: [] };
    const removable = row.state === "pending" || (row.state === "failed" && row.question_id === null);
    if (!removable || row.interrupt === true) return { result: INPUT_CLOSED, writes: [] };
    return withdrawn(deps, row);
  };
}

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

type ActiveInput = LocalInputRow & { readonly state: MachineInput["state"] };

// 渡していないか結果を受けていない入力。一時停止の途中か一時停止中のセッションの分は、再開するまで出さない
async function activeInputs(db: Db, machineId: string, nowMs: number): Promise<ActiveInput[]> {
  const open = (await readInputs(db, machineId, nowMs)).filter((row): row is ActiveInput => row.state === "pending" || row.state === "claimed");
  if (open.length === 0) return [];
  const sessions = new Map((await readContainers(db, machineId)).map((row) => [row.session_id as string, row]));
  return open.filter((row) => {
    const session = sessions.get(row.container_id);
    return (session === undefined || !isPausedContainer(session)) && !isMissedInterrupt(row, session, nowMs);
  });
}

/** 渡す前のまま待っている、返事の要らない知らせか */
export const isWaitingNotice = (row: LocalInputRow): boolean => row.state === "pending" && isNoReplyNotice(row);

// 待っている知らせを最後に回す。会話が文を受け取れない間は待ち続けるので、先に返すと、後から送った文がその後ろで止まる（#3601）
const noticesLast = (rows: readonly ActiveInput[]): ActiveInput[] => [...rows.filter((row) => !isWaitingNotice(row)), ...rows.filter(isWaitingNotice)];

// 渡していないか結果を受けていない入力があるか。読めなければ、あるものとして読みに行かせる
export async function hasInputs(db: Db, machineId: Id<"mch">, nowMs: number): Promise<boolean> {
  return mayExist(await readingOf(async () => (await activeInputs(db, machineId, nowMs))[0]));
}

// マシンへ渡す入力の一覧と、会話の文の頭に添える持ち主の呼び名。呼び名は 1 つだけ返せるので、最も新しい文のものにする。本文の形が違えば null
// 画像を添えた文は、画像を受け取れる（images）nd ランタイムにだけ返す。受け取れない版へは、文だけを渡さずに待たせる。
// 文の取り消しを兼ねた停止は、読める（cancels）nd ランタイムにだけ返す。前の版は知らない項目で応答の全体を読めなくなる
export async function inputsList(db: Db, machineId: Id<"mch">, body: unknown, nowMs: number, images: ImageStore | null = null, cancels = false): Promise<{ readonly inputs: readonly MachineInput[]; readonly owner_name?: string } | null> {
  const parsed = inputsRequest.safeParse(body);
  if (!parsed.success) return null;
  // 会話の文は 1 つずつ渡すので、次の文は前の文が確定してから返す（作業の終わりを待つ文で、問いへの答えの枠を埋めない）
  const waiting = new Set<string>();
  const rows = noticesLast(await activeInputs(db, machineId, nowMs))
    .filter((row) => {
      if (row.interrupt === true) return parsed.data.interrupts === true && (row.message_id === undefined || cancels);
      if (row.question_id !== null) return true;
      // 出所を読めない前の版は、エージェントの文に人の印を付けてしまうので渡さない（更新するまで渡す前のまま待つ）
      if (row.origin !== undefined && parsed.data.origins !== true) return false;
      // 別のセッションから届いた文の出所を読めない前の版は、応答の全体を読めなくなるので渡さない。同じ会話の次の文は待たせない
      if (row.origin === "session_message" && parsed.data.session_messages !== true) return false;
      // 受け入れテストの依頼も同じ
      if (isAcceptanceOrigin(row.origin) && parsed.data.acceptance_tests !== true) return false;
      // 渡らなかったことの知らせも同じ
      if (row.origin === "session_message_failed" && parsed.data.message_failures !== true) return false;
      const key = `${row.container_id}#${row.session_id}`;
      if (parsed.data.messages !== true || waiting.has(key)) return false;
      waiting.add(key);
      // 命令の印を読めない前の版は、命令を文として hook へ置いてしまうので渡さない。入力の順を守るため、同じ会話の次の文も命令が終わるまで待つ
      if (row.command === true && parsed.data.commands !== true) return false;
      return row.images === undefined || images !== null;
    })
    .slice(0, INPUT_BATCH_MAX);
  const ownerName = rows.findLast((row) => row.owner_name !== undefined)?.owner_name;
  const inputs = await Promise.all(
    rows.map(async (row) => {
      const { input_id, container_id, session_id, question_id, answers, interrupt, message_id, command, origin, from_session, state } = row;
      return {
        input_id,
        container_id,
        session_id,
        question_id,
        answers,
        ...(row.images === undefined || images === null ? {} : { images: await imagesForMachine(images, row) }),
        ...(interrupt === undefined ? {} : { interrupt }),
        ...(message_id === undefined ? {} : { message_id }),
        ...(command === undefined ? {} : { command }),
        ...(origin === undefined ? {} : { origin }),
        ...(from_session === undefined ? {} : { from_short_id: from_session.short_id }),
        state,
      };
    }),
  );
  return { inputs, ...(ownerName === undefined ? {} : { owner_name: ownerName }) };
}

// 受けた結果に移れる今の状態。pending は、渡らなかったと分かった会話の文を渡す前に戻す。claimed と確定の送り直しは、書かずに記録済みとして返す
const FROM: Readonly<Record<InputResult["state"], readonly LocalInputRow["state"][]>> = {
  claimed: ["pending"],
  delivered: ["claimed"],
  failed: ["pending", "claimed"],
  pending: ["claimed"],
  withdrawn: ["pending", "claimed"],
};
// 応答の停止は取り下げと競わないので、渡し始めを記さずに結果だけを受ける
const INTERRUPT_FROM: typeof FROM = { claimed: [], delivered: ["pending"], failed: ["pending"], pending: [], withdrawn: [] };

// マシンから受けた結果の書き込みと、結果ごとの扱いと、この書き込みで終わる入力（ended）と、そのうち渡ったもの（delivered）と渡せなかったもの（failed。結果の理由を持つ）。今の状態と合わないものは closed で返す。本文の形が違えば null。自分では書かない
export async function inputResultsCreate(db: Db, machineId: Id<"mch">, body: unknown, nowMs: number): Promise<{ readonly writes: readonly TransactItem[]; readonly results: readonly ("recorded" | "closed")[]; readonly ended: readonly LocalInputRow[]; readonly delivered: readonly LocalInputRow[]; readonly failed: readonly LocalInputRow[] } | null> {
  const parsed = inputResultsRequest.safeParse(body);
  if (!parsed.success) return null;
  const reported = parsed.data.results;
  if (new Set(reported.map((r) => r.input_id)).size !== reported.length) return null;
  const rows = await Promise.all(reported.map((r) => readInput(db, machineId, r.input_id, nowMs)));
  const writes: TransactItem[] = [];
  const ended: LocalInputRow[] = [];
  const delivered: LocalInputRow[] = [];
  const failed: LocalInputRow[] = [];
  const results = reported.map((result, index) => {
    const row = rows[index] ?? null;
    if (row === null) return "closed";
    if (row.state === result.state) return "recorded";
    // 手元で外せるのは会話の文だけ
    if (result.state === "withdrawn" && row.question_id !== null) return "closed";
    if (!(row.interrupt === true ? INTERRUPT_FROM : FROM)[result.state].includes(row.state)) return "closed";
    writes.push(moveTo(row, result, "fail"));
    if (result.state !== "claimed" && result.state !== "pending") ended.push(row);
    if (result.state === "delivered") delivered.push(row);
    if (result.state === "failed") failed.push({ ...row, state: "failed", failure: result.failure });
    return "recorded";
  });
  return { writes, results, ended, delivered, failed };
}
