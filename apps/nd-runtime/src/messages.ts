import { lchown, lstat, mkdir, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sessionMessage, type InputResult, type MachineInput, type MessageState, type SessionMessage } from "@nd-factory/contracts/machine-endpoint";
import { WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { isNoReplyNotice } from "@nd-factory/contracts/triage";
import { createClock } from "@nd-factory/core/clock";
import { newTokenSecret } from "@nd-factory/core/ids";
import { z } from "zod";
import type { LogPosition } from "./message-landing.ts";
import { exists, readJsonFile, waitPoll } from "./questions.ts";
import { orMissing, writeFileAtomic } from "./state.ts";

// 手元の会話へ、フロントの文を渡す部分。作業の終わりに裏で待つ hook・ツールの実行の切れ目の hook と、nd ランタイムが、共有ディレクトリの `messages/` のファイルでやり取りする。
// 名前は `<会話の ID>.<種類>` で、idle は文を待っている hook の印、busy は最後に作業を始めた時刻、message は渡す文、handed は渡した文。
// message は作業中にも置く。ツールの実行の切れ目の hook が先に受け取り、切れ目が来なければ、作業の終わりに待つ hook が受け取る。
// hook は、渡す直前に message の名前を handed に変える。名前の変更は 1 回だけ通るので、message も handed も無い文は、渡っていないと言い切れる。
// handed は hook が受け取った印で、Claude が受け取ったとは限らない。log に残した位置から後の会話ログに文が載ったら、渡したとする（message-landing.ts）。
// standby は作業の途中で控えている hook の印、ended は最後に作業が終わった時刻と、途中で終わったか（Esc で止めたか、誤りで切れた）

const MESSAGES_DIR = "messages";
const FILE_NAME = /^(.+)\.(idle|busy|message|handed)$/;
type FileKind = "idle" | "busy" | "message" | "handed" | "log" | "standby" | "ended";

const logFile = z.strictObject({ input_id: z.string(), path: z.string().min(1), offset: z.int().min(0) });
const endedFile = z.strictObject({ at: z.number(), interrupted: z.boolean() });

/** 文を待つ長さの上限（ミリ秒）。hook の時間切れ（24 時間）より先に、待っている印を自分で消す */
const WAIT_LIMIT_MS = 86_340_000;
/** 待つのをやめる時刻。hook の時間切れは、プロセスの始まりから数える */
const waitUntilMs = (): number => performance.timeOrigin + WAIT_LIMIT_MS;

/** 会話ごとの受け渡しのファイルの置き場。hook が、会話の Claude Code の利用者で作る */
export const messagesDir = (relayDir: string): string => join(relayDir, MESSAGES_DIR);
const fileOf = (relayDir: string, sessionId: string, kind: FileKind): string => join(messagesDir(relayDir), `${sessionId}.${kind}`);
const isDirectory = async (path: string): Promise<boolean> => (await lstat(path).catch(() => null))?.isDirectory() === true;

async function messageStateOf(relayDir: string, sessionId: string): Promise<MessageState> {
  const path = (kind: FileKind): string => fileOf(relayDir, sessionId, kind);
  // message を先に読む。逆にすると、読む間に渡った文がどちらにも無いように見え、渡っていないと取り違える
  const message = await readJsonFile(path("message"), sessionMessage);
  const handed = await readJsonFile(path("handed"), sessionMessage);
  const phase = (await exists(path("idle"))) ? "idle" : (await exists(path("busy"))) ? "busy" : "closed";
  return { session_id: sessionId, phase, message: message?.input_id ?? null, handed: handed?.input_id ?? null };
}

/** 共有ディレクトリにある、会話ごとの文の受け渡しの状態。`messages/` が無いか、リンクなら空。会話の ID の形でない名前のファイルは見ない */
export async function listMessages(relayDir: string): Promise<MessageState[]> {
  if (!(await isDirectory(messagesDir(relayDir)))) return [];
  const sessions = new Set((await readdir(messagesDir(relayDir))).flatMap((name) => FILE_NAME.exec(name)?.[1] ?? []).filter((id) => WRAPPER_ID_PATTERN.test(id)));
  return await Promise.all([...sessions].sort().map((sessionId) => messageStateOf(relayDir, sessionId)));
}

/** 渡した印のある文と、それが載るはずの会話ログの位置。渡した文が無いか、位置を残していなければ null */
export async function handedMessage(relayDir: string, sessionId: string): Promise<{ text: string; log: LogPosition } | null> {
  const handed = await readJsonFile(fileOf(relayDir, sessionId, "handed"), sessionMessage);
  const log = await readJsonFile(fileOf(relayDir, sessionId, "log"), logFile);
  return handed === null || log?.input_id !== handed.input_id ? null : { text: handed.text, log };
}

/**
 * 文を待っている会話か作業中の会話に文を置き、置いた後の状態を返す。同じ文を何度置いても、渡るのは 1 回だけ。`message` が null なら、確定した文を片付ける。
 * `log` は会話ログの今の終わり。文が載ったかを、ここから後で確かめる
 */
export async function putMessage(relayDir: string, sessionId: string, message: SessionMessage | null, log: LogPosition | null = null): Promise<MessageState> {
  const path = (kind: FileKind): string => fileOf(relayDir, sessionId, kind);
  const state = await messageStateOf(relayDir, sessionId);
  if (!(await isDirectory(messagesDir(relayDir)))) return state;
  if (message === null) {
    for (const kind of ["message", "handed", "log"] as const) await rm(path(kind), { force: true });
  } else if (state.phase !== "closed" && state.message === null && state.handed !== message.input_id) {
    const mark = await lstat(path(state.phase)).catch(() => null);
    if (mark?.isFile() !== true) return await messageStateOf(relayDir, sessionId);
    if (log !== null) await writeFileAtomic(path("log"), JSON.stringify({ input_id: message.input_id, path: log.path, offset: log.offset }), 0o600);
    await writeFileAtomic(path("message"), JSON.stringify(message), 0o600);
    // 収集コンテナは root で書くので、hook の利用者が読めるようにする。その前に hook が受け取っていることがある
    await lchown(path("message"), mark.uid, mark.gid).catch(() => undefined);
    // 置く間に会話が終わっていたら引き取る。先に hook が受け取っていれば handed が残る
    if ((await messageStateOf(relayDir, sessionId)).phase === "closed") await rm(path("message"), { force: true });
  }
  return await messageStateOf(relayDir, sessionId);
}

/**
 * 置いてある文 `inputId` を、hook が受け取る前なら外し、外した後の状態を返す。外す（unlink）のと hook が受け取る（名前の変更）のは同じファイルを取り合い、片方だけが通る。
 * 返した状態の `handed` がこの文なら会話に渡っていて、違えば渡っておらず、もう渡らない
 */
export async function cancelMessage(relayDir: string, sessionId: string, inputId: string): Promise<MessageState> {
  const path = fileOf(relayDir, sessionId, "message");
  if ((await readJsonFile(path, sessionMessage))?.input_id === inputId) await orMissing(unlink(path), undefined);
  return await messageStateOf(relayDir, sessionId);
}

type Place = { readonly container_id: string };
export type Conversation = Pick<MachineInput, "container_id" | "session_id">;

/** 文を受け取れない会話への文の扱い。cause があれば渡せなかったと返し、無ければ、待たせている理由（held。分からなければ無い）を添えて待たせる */
export type ClosedStep = { readonly cause: NonNullable<InputResult["cause"]> } | { readonly cause?: undefined; readonly held?: NonNullable<InputResult["held"]> };

/** 会話の今の様子。中継が切り替えた会話への文は、続きの会話へ渡す */
export type ConversationView = {
  /** 会話の続きの、今の会話の ID。続きが無ければ同じ ID */
  currentOf: (conversation: Conversation) => string;
  /** 文を受け取れない会話への文を、待たせるか、渡せなかったと返すか */
  closed: (conversation: Conversation) => ClosedStep;
  /** 渡す前の文を待たせている理由のうち、サービスへ最後に知らせたもの */
  toldHeld: (inputId: string) => InputResult["held"];
  /** hook が受け取ってから、会話ログに載らないまま待つ長さを過ぎた文か */
  lost: (inputId: string) => boolean;
};

/** 会話の文か。問いへの答え・応答の停止・許す命令は当たらない */
export const isConversationMessage = ({ question_id, interrupt, command }: MachineInput): boolean => question_id === null && interrupt !== true && command !== true;

/**
 * 受けた入力のうち会話の文と、今の会話の状態から、サービスへ返す結果と、手元に置く文（`session_id` は渡す先の会話）を決める。会話の状態を読めた回だけ呼ぶ。
 * hook が受け取った文は、会話ログに載ったのを見てから渡したと返す。載らないまま時間が過ぎたら、届いたか確かめられないと返す。
 * 会話を起こしている間・切り替えの途中・セッションが止まっている間の文は、理由を添えて渡す前のまま待たせる（その間はフロントから取り下げられる）。置いた文が渡らないまま会話が終わったら、渡す前に戻す。
 * 返事の要らない知らせは、会話が文を受け取れない間はいつも待たせ、同じ会話の次の文を止めない（#3601）
 */
export function planMessages(inputs: readonly MachineInput[], states: readonly (MessageState & Place)[], view: ConversationView): { results: InputResult[]; place: MachineInput[] } {
  const results: InputResult[] = [];
  const place: MachineInput[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    if (!isConversationMessage(input)) continue;
    const target = { ...input, session_id: view.currentOf(input) };
    const key = `${target.container_id} ${target.session_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const here = states.filter((s) => s.container_id === input.container_id);
    const state = here.find((s) => s.session_id === target.session_id);
    const report = (state: InputResult["state"], detail: Pick<InputResult, "failure" | "cause" | "held"> = {}): void => void results.push({ input_id: input.input_id, state, ...detail });
    // 前の会話へ渡した直後に切り替わっても、続きの会話へ二度は渡さない
    const handed = here.find((s) => s.handed === input.input_id);
    if (handed !== undefined) {
      if (handed.landed === true) report("delivered");
      else if (view.lost(input.input_id)) report("failed", { failure: "unconfirmed" });
    } else if (state === undefined || state.phase === "closed") {
      const isNotice = isNoReplyNotice(input);
      if (isNotice) seen.delete(key);
      const step = isNotice ? {} : view.closed(target);
      if (step.cause !== undefined) report("failed", { failure: "not_delivered", cause: step.cause });
      else if (input.state !== "pending" || step.held?.reason !== view.toldHeld(input.input_id)?.reason) report("pending", step);
    } else if (input.state === "pending") {
      if (state.message === null) report("claimed");
    } else if (state.message === input.input_id) continue;
    else if (state.message === null) place.push(target);
    else report("pending");
  }
  return { results, place };
}

// ---- hook の側 ----

/** 作業が始まったことを残す。待っている hook を終わらせる。まだ渡っていない文は残し、次の切れ目か作業の終わりに渡す */
export async function startWork(relayDir: string, sessionId: string, startedMs: number): Promise<void> {
  await mkdir(messagesDir(relayDir), { recursive: true, mode: 0o700 });
  await writeFileAtomic(fileOf(relayDir, sessionId, "busy"), String(startedMs), 0o600);
  await rm(fileOf(relayDir, sessionId, "idle"), { force: true });
}

/** 作業が終わったことを残す。控えている hook は、途中で終わった（Esc で止めたか、応答が誤りで切れた）ときだけ文を待ち始め、ほかは終わる */
export async function endWork(relayDir: string, sessionId: string, endedMs: number, interrupted: boolean): Promise<void> {
  await mkdir(messagesDir(relayDir), { recursive: true, mode: 0o700 });
  await writeFileAtomic(fileOf(relayDir, sessionId, "ended"), JSON.stringify({ at: endedMs, interrupted }), 0o600);
}

/**
 * 作業の始まりから控え、Esc で止められるか、応答が誤りで切れたら、その時刻を返す。`startedMs` は、この hook が始まった時刻。
 * 作業がふつうに終わったか、次の hook が控え始めたか、止められたか、Claude Code が終わったときは null。控える hook も、会話ごとに最後の 1 つだけが残る
 */
export async function waitForInterrupt(relayDir: string, sessionId: string, startedMs: number, signal: AbortSignal | undefined, listening: () => Promise<boolean>): Promise<number | null> {
  const standby = fileOf(relayDir, sessionId, "standby");
  const token = newTokenSecret();
  await mkdir(messagesDir(relayDir), { recursive: true, mode: 0o700 });
  await writeFileAtomic(standby, token, 0o600);
  while (signal?.aborted !== true && createClock().epochMs() < waitUntilMs() && (await listening())) {
    if ((await readFile(standby, "utf8").catch(() => null)) !== token) return null;
    const ended = await readJsonFile(fileOf(relayDir, sessionId, "ended"), endedFile);
    if (ended !== null && ended.at > startedMs) return ended.interrupted ? ended.at : null;
    await waitPoll(signal);
  }
  return null;
}

/**
 * 会話が止まっている間、フロントの文を待つ。来たら、渡した印を残してから文を返す。`startedMs` は、この hook が始まった時刻か、控えていた hook では作業が途中で終わった時刻。
 * 端末で作業が始まったか、次の hook が待ち始めたか、止められたか、渡す相手の Claude Code が終わった（`listening`）ときは null。
 * 待つ hook は、会話ごとに最後の 1 つだけが残る
 */
export async function waitForMessage(
  relayDir: string,
  sessionId: string,
  startedMs: number,
  signal?: AbortSignal,
  listening: () => Promise<boolean> = () => Promise.resolve(true),
): Promise<string | null> {
  const path = (kind: FileKind): string => fileOf(relayDir, sessionId, kind);
  const token = newTokenSecret();
  const read = async (kind: FileKind): Promise<string | null> => await readFile(path(kind), "utf8").catch(() => null);
  const waiting = async (): Promise<boolean> => (await read("idle")) === token;
  await mkdir(messagesDir(relayDir), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path("idle"), token, 0o600);
  // この hook の起動が遅れ、その間に次の作業が始まっていた
  if (Number((await read("busy")) ?? 0) > startedMs) {
    if (await waiting()) await rm(path("idle"), { force: true });
    return null;
  }
  const clock = createClock();
  const until = waitUntilMs();
  while (signal?.aborted !== true && clock.epochMs() < until) {
    if (!(await waiting())) return null;
    if (!(await listening())) break;
    const text = await takeMessage(relayDir, sessionId);
    if (text !== null) {
      // もう渡した印があるので、後始末に失敗しても文を返す。裏の作業の終わりの知らせと重なり、次の hook が待ち始めていれば、その印は消さない
      if (await waiting()) {
        await writeFileAtomic(path("busy"), String(startedMs), 0o600).catch(() => undefined);
        await rm(path("idle"), { force: true }).catch(() => undefined);
      }
      return text;
    }
    await waitPoll(signal);
  }
  if (await waiting()) await closeSessionMessages(relayDir, sessionId);
  return null;
}

/** 置いてある文を、渡した印を残してから返す。待たない。無いか、先に引き取られていれば null */
export async function takeMessage(relayDir: string, sessionId: string): Promise<string | null> {
  const path = (kind: FileKind): string => fileOf(relayDir, sessionId, kind);
  const message = await readJsonFile(path("message"), sessionMessage);
  return message !== null && (await take(path("message"), path("handed"))) ? message.text : null;
}

/** 名前を変えられたら true。先に引き取られていれば false */
async function take(from: string, to: string): Promise<boolean> {
  return await orMissing(rename(from, to).then(() => true), false);
}

/** 終わった会話を、文を受け取れない状態にする。渡した印は、nd ランタイムが送るまで残す */
export async function closeSessionMessages(relayDir: string, sessionId: string): Promise<void> {
  for (const kind of ["idle", "busy", "message", "standby", "ended"] as const) await rm(fileOf(relayDir, sessionId, kind), { force: true });
}
