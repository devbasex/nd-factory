import { lchown, lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { sessionMessage, type InputResult, type MachineInput, type MessageState, type SessionMessage } from "@nd-factory/contracts/machine-endpoint";
import { createClock } from "@nd-factory/core/clock";
import { newTokenSecret } from "@nd-factory/core/ids";
import { exists, readJsonFile, waitPoll } from "./questions.ts";
import { isErrno, writeFileAtomic } from "./state.ts";

// 手元の会話へ、画面の文を渡す部分。作業の終わりに裏で待つ hook と nd ランタイムが、共有ディレクトリの `messages/` のファイルでやり取りする。
// 名前は `<会話の ID>.<種類>` で、idle は文を待っている hook の印、busy は最後に作業を始めた時刻、message は渡す文、handed は渡した文。
// hook は、渡す直前に message の名前を handed に変える。名前の変更は 1 回だけ通るので、message も handed も無い文は、渡っていないと言い切れる

const MESSAGES_DIR = "messages";
const FILE_NAME = /^(.+)\.(idle|busy|message|handed)$/;
type FileKind = "idle" | "busy" | "message" | "handed";

/** 文を待つ長さの上限（ミリ秒）。hook の時間切れ（24 時間）より先に、待っている印を自分で消す */
const WAIT_LIMIT_MS = 86_340_000;

const messagesDir = (relayDir: string): string => join(relayDir, MESSAGES_DIR);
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

/** 共有ディレクトリにある、会話ごとの文の受け渡しの状態。`messages/` が無いか、リンクなら空 */
export async function listMessages(relayDir: string): Promise<MessageState[]> {
  if (!(await isDirectory(messagesDir(relayDir)))) return [];
  const sessions = new Set((await readdir(messagesDir(relayDir))).flatMap((name) => FILE_NAME.exec(name)?.[1] ?? []));
  return await Promise.all([...sessions].sort().map((sessionId) => messageStateOf(relayDir, sessionId)));
}

/** 文を待っている会話に文を置き、置いた後の状態を返す。同じ文を何度置いても、渡るのは 1 回だけ。`message` が null なら、確定した文を片付ける */
export async function putMessage(relayDir: string, sessionId: string, message: SessionMessage | null): Promise<MessageState> {
  const path = (kind: FileKind): string => fileOf(relayDir, sessionId, kind);
  const state = await messageStateOf(relayDir, sessionId);
  if (!(await isDirectory(messagesDir(relayDir)))) return state;
  if (message === null) {
    await rm(path("message"), { force: true });
    await rm(path("handed"), { force: true });
  } else if (state.phase === "idle" && state.message === null && state.handed !== message.input_id) {
    const waiting = await lstat(path("idle")).catch(() => null);
    if (waiting?.isFile() !== true) return await messageStateOf(relayDir, sessionId);
    await writeFileAtomic(path("message"), JSON.stringify(message), 0o600);
    // 収集コンテナは root で書くので、待っている hook の利用者が読めるようにする。その前に hook が受け取っていることがある
    await lchown(path("message"), waiting.uid, waiting.gid).catch(() => undefined);
    // 置く間に端末で作業が始まっていたら引き取る。先に hook が受け取っていれば handed が残る
    if (!(await exists(path("idle")))) await rm(path("message"), { force: true });
  }
  return await messageStateOf(relayDir, sessionId);
}

type Place = { readonly container_id: string };
type Conversation = Pick<MachineInput, "container_id" | "session_id">;

/** 会話の今の様子。中継が切り替えた会話への文は、続きの会話へ渡す */
export type ConversationView = {
  /** その置き場の会話を今読めているか */
  knows: (containerId: string) => boolean;
  /** 会話の続きの、今の会話の ID。続きが無ければ同じ ID */
  currentOf: (conversation: Conversation) => string;
  /** 中継が切り替えている途中で、続きの会話がまだ文を受けられないか */
  switching: (conversation: Conversation) => boolean;
};

/**
 * 受けた入力のうち会話の文と、今の会話の状態から、サービスへ返す結果と、手元に置く文（`session_id` は渡す先の会話）を決める。
 * 作業中と切り替えの途中の文は渡す前のまま待たせる（その間は画面から取り下げられる）。置いた文が渡らないまま作業が始まったら、渡す前に戻す
 */
export function planMessages(inputs: readonly MachineInput[], states: readonly (MessageState & Place)[], view: ConversationView): { results: InputResult[]; place: MachineInput[] } {
  const results: InputResult[] = [];
  const place: MachineInput[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    if (input.question_id !== null || !view.knows(input.container_id)) continue;
    const target = { ...input, session_id: view.currentOf(input) };
    const key = `${target.container_id} ${target.session_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const here = states.filter((s) => s.container_id === input.container_id);
    const state = here.find((s) => s.session_id === target.session_id);
    const report = (next: InputResult["state"]): void => void results.push({ input_id: input.input_id, state: next });
    // 前の会話へ渡した直後に切り替わっても、続きの会話へ二度は渡さない
    if (here.some((s) => s.handed === input.input_id)) report("delivered");
    else if (state === undefined || state.phase === "closed") {
      if (!view.switching(target)) report("failed");
      else if (input.state !== "pending") report("pending");
    } else if (input.state === "pending") {
      if (state.phase === "idle" && state.message === null) report("claimed");
    } else if (state.message === input.input_id) continue;
    else if (state.phase === "idle" && state.message === null) place.push(target);
    else report("pending");
  }
  return { results, place };
}

// ---- hook の側 ----

/** 作業が始まったことを残す。待っている hook を終わらせ、まだ渡っていない文を引き取る（nd ランタイムが渡す前に戻す） */
export async function startWork(relayDir: string, sessionId: string, startedMs: number): Promise<void> {
  await mkdir(messagesDir(relayDir), { recursive: true, mode: 0o700 });
  await writeFileAtomic(fileOf(relayDir, sessionId, "busy"), String(startedMs), 0o600);
  await rm(fileOf(relayDir, sessionId, "idle"), { force: true });
  await rm(fileOf(relayDir, sessionId, "message"), { force: true });
}

/**
 * 会話が止まっている間、画面の文を待つ。来たら、渡した印を残してから文を返す。`startedMs` は、この hook が始まった時刻。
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
  // 前に待っていた hook が受け取らずに終わった文を、今ごろ渡さない
  await rm(path("message"), { force: true });
  await writeFileAtomic(path("idle"), token, 0o600);
  // この hook の起動が遅れ、その間に次の作業が始まっていた
  if (Number((await read("busy")) ?? 0) > startedMs) {
    if (await waiting()) {
      await rm(path("idle"), { force: true });
      await rm(path("message"), { force: true });
    }
    return null;
  }
  const clock = createClock();
  const until = clock.epochMs() + WAIT_LIMIT_MS;
  while (signal?.aborted !== true && clock.epochMs() < until) {
    if (!(await waiting())) return null;
    if (!(await listening())) break;
    const message = await readJsonFile(path("message"), sessionMessage);
    if (message !== null && (await take(path("message"), path("handed")))) {
      // もう渡した印があるので、後始末に失敗しても文を返す。裏の作業の終わりの知らせと重なり、次の hook が待ち始めていれば、その印は消さない
      if (await waiting()) {
        await writeFileAtomic(path("busy"), String(startedMs), 0o600).catch(() => undefined);
        await rm(path("idle"), { force: true }).catch(() => undefined);
      }
      return message.text;
    }
    await waitPoll(signal);
  }
  if (await waiting()) await closeSessionMessages(relayDir, sessionId);
  return null;
}

/** 名前を変えられたら true。先に引き取られていれば false */
async function take(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

/** 終わった会話を、文を受け取れない状態にする。渡した印は、nd ランタイムが送るまで残す */
export async function closeSessionMessages(relayDir: string, sessionId: string): Promise<void> {
  for (const kind of ["idle", "busy", "message"] as const) await rm(fileOf(relayDir, sessionId, kind), { force: true });
}
