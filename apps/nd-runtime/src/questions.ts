import { constants } from "node:fs";
import { lchown, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isQuestionOf, localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { questionState, type InputResult, type MachineInput, type QuestionState } from "@nd-factory/contracts/machine-endpoint";
import { questionAnswers } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { HELD_BY_DRAFT } from "./session-commands.ts";
import { writeFileAtomic } from "./state.ts";

// Claude Code の問い（AskUserQuestion）へ、フロントの答えを渡す部分。hook と nd ランタイムは、共有ディレクトリの `questions/` のファイルでやり取りする。
// 名前は `<会話の ID>.<問いの ID>.<種類>` で、open は hook が待っている印、answer は渡す答え、result は確定した答えとその答えが通ったか。
// 開発コンテナの中のファイルは、コンテナの中の人が何でも置けるので、リンクをたどらず、形を確かめてから使う

const QUESTIONS_DIR = "questions";
const FILE_NAME = /^(.+)\.([0-9a-f]{32}-\d{1,16})\.(open|answer|result)$/;
const FILE_MAX_BYTES = 262_144;
/** hook がフロントからの答えと文を見に行く間隔（ミリ秒） */
const POLL_MS = 500;

const answerFile = z.strictObject({ input_id: questionState.shape.answer.unwrap(), answers: questionAnswers });
const resultFile = questionState.shape.result.unwrap();
export type QuestionAnswer = z.infer<typeof answerFile>;
/** フロントからの入力のうち、問いへの答え */
export type AnswerInput = MachineInput & { question_id: string };
type FileKind = "open" | "answer" | "result";

const questionsDir = (relayDir: string): string => join(relayDir, QUESTIONS_DIR);
const fileOf = (relayDir: string, sessionId: string, questionId: string, kind: FileKind): string => join(questionsDir(relayDir), `${sessionId}.${questionId}.${kind}`);

/** 共有ディレクトリの JSON のファイルを読む。無い・読めない・形が違うときは null */
export async function readJsonFile<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > FILE_MAX_BYTES) return null;
      return schema.parse(JSON.parse(await handle.readFile("utf8")));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export const exists = async (path: string): Promise<boolean> => (await lstat(path).catch(() => null))?.isFile() === true;

/** 共有ディレクトリにある問いの状態。`questions/` が無いか、リンクなら空 */
export async function listQuestions(relayDir: string): Promise<QuestionState[]> {
  const dir = questionsDir(relayDir);
  if ((await lstat(dir).catch(() => null))?.isDirectory() !== true) return [];
  const names = new Map<string, { sessionId: string; questionId: string }>();
  for (const name of (await readdir(dir)).sort()) {
    const [, sessionId, questionId] = FILE_NAME.exec(name) ?? [];
    if (sessionId !== undefined && questionId !== undefined) names.set(`${sessionId}.${questionId}`, { sessionId, questionId });
  }
  const states: QuestionState[] = [];
  for (const { sessionId, questionId } of names.values()) {
    const path = (kind: FileKind): string => fileOf(relayDir, sessionId, questionId, kind);
    const parsed = questionState.safeParse({
      session_id: sessionId,
      question_id: questionId,
      open: await exists(path("open")),
      answer: (await readJsonFile(path("answer"), answerFile))?.input_id ?? null,
      result: await readJsonFile(path("result"), resultFile),
    });
    if (parsed.success) states.push(parsed.data);
  }
  return states;
}

/** 開いている問いに答えを置く。問いが閉じていれば何もしない。`answer` が null なら、確定した答えを片付ける */
export async function putAnswer(relayDir: string, sessionId: string, questionId: string, answer: QuestionAnswer | null): Promise<void> {
  const path = (kind: FileKind): string => fileOf(relayDir, sessionId, questionId, kind);
  if ((await lstat(questionsDir(relayDir)).catch(() => null))?.isDirectory() !== true) return;
  if (answer === null) {
    await rm(path("answer"), { force: true });
    await rm(path("result"), { force: true });
    return;
  }
  const waiting = await lstat(path("open")).catch(() => null);
  if (waiting?.isFile() !== true) return;
  await writeFileAtomic(path("answer"), JSON.stringify(answer), 0o600);
  // 収集コンテナは root で書くので、待っている hook の利用者が読めるようにする
  await lchown(path("answer"), waiting.uid, waiting.gid);
}

type Place = { readonly container_id: string };

/**
 * 受けた入力のうち問いへの答えと、今の問いの状態から、サービスへ返す結果と、手元に置く答えを決める。問いを読めた回だけ呼ぶ。
 * 答えを置くのは claimed を記した後だけ（記した後はフロントから取り下げられない）で、1 つの問いには 1 つずつ渡す。
 * drafted は、渡す先の端末に人の書きかけの文がある答え（入力の ID）。まだ置いていなければ、渡す前に戻して、書きかけが消えるまで待たせる
 */
export function planAnswers(inputs: readonly MachineInput[], questions: readonly (QuestionState & Place)[], drafted: ReadonlySet<string> = new Set()): { results: InputResult[]; place: AnswerInput[] } {
  const results: InputResult[] = [];
  const place: AnswerInput[] = [];
  const busy = new Set<string>();
  for (const input of inputs) {
    const { question_id } = input;
    if (question_id === null) continue;
    const key = `${input.container_id} ${input.session_id} ${question_id}`;
    const question = questions.find((q) => q.container_id === input.container_id && q.session_id === input.session_id && q.question_id === question_id);
    if (question?.result?.input_id === input.input_id) results.push(question.result.delivered ? { input_id: input.input_id, state: "delivered" } : { input_id: input.input_id, state: "failed", failure: "not_delivered", ...(question.open ? {} : { cause: "question_closed" }) });
    else if (question?.open !== true) results.push({ input_id: input.input_id, state: "failed", failure: "not_delivered", cause: "question_closed" });
    else if (!busy.has(key) && question.result === null && (question.answer === null || question.answer === input.input_id)) {
      if (question.answer === null && drafted.has(input.input_id)) results.push({ input_id: input.input_id, ...HELD_BY_DRAFT });
      else if (input.state === "pending") results.push({ input_id: input.input_id, state: "claimed" });
      else if (question.answer === null) place.push({ ...input, question_id });
    }
    busy.add(key);
  }
  return { results, place };
}

// ---- hook の側 ----

/**
 * 端末に問いが出ている間、フロントの答えを待つ。答えが来たら、hook の標準出力に出す文を返す（Claude Code が本人の答えとして受ける）。
 * 端末で先に答えた（`.open` が消えた）か、止められたときは null
 */
export async function waitForAnswer(relayDir: string, sessionId: string, toolInput: Record<string, unknown>, nowMs: number, signal?: AbortSignal): Promise<string | null> {
  const questions = localQuestionsOf(toolInput);
  if (questions.length === 0) return null;
  const questionId = `${localQuestionDigest(questions)}-${nowMs}`;
  const path = (kind: FileKind): string => fileOf(relayDir, sessionId, questionId, kind);
  await mkdir(questionsDir(relayDir), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path("open"), "", 0o600);
  while (signal?.aborted !== true) {
    if (!(await exists(path("open")))) return null;
    const answer = await readJsonFile(path("answer"), answerFile);
    if (answer !== null && answer.answers.length === questions.length) {
      const answers = Object.fromEntries(questions.map((q, i) => [q.question, answer.answers[i]]));
      return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { ...toolInput, answers } } } });
    }
    if (answer !== null) await settle(relayDir, sessionId, questionId, answer, false);
    await waitPoll(signal);
  }
  await rm(path("open"), { force: true });
  return null;
}

/** 次に見に行くまで待つ。止められたら、すぐに終わる */
export async function waitPoll(signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, POLL_MS);
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function settle(relayDir: string, sessionId: string, questionId: string, answer: QuestionAnswer, delivered: boolean): Promise<void> {
  await writeFileAtomic(fileOf(relayDir, sessionId, questionId, "result"), JSON.stringify({ input_id: answer.input_id, delivered }), 0o600);
  await rm(fileOf(relayDir, sessionId, questionId, "answer"), { force: true });
}

/** 答えの決まった問いを閉じ、渡した答えが通ったかを残す。待っている hook は `.open` が消えたのを見て終わる */
export async function closeQuestion(relayDir: string, sessionId: string, toolInput: unknown, toolResponse: unknown): Promise<void> {
  const questions = localQuestionsOf(toolInput);
  const digest = localQuestionDigest(questions);
  const given = z.object({ answers: z.record(z.string(), z.unknown()) }).safeParse(toolResponse);
  for (const state of await listQuestions(relayDir)) {
    if (state.session_id !== sessionId || !isQuestionOf(state.question_id, digest)) continue;
    const answer = await readJsonFile(fileOf(relayDir, sessionId, state.question_id, "answer"), answerFile);
    if (answer !== null) {
      const delivered = given.success && questions.every((q, i) => given.data.answers[q.question] === answer.answers[i]);
      await settle(relayDir, sessionId, state.question_id, answer, delivered);
    }
    await rm(fileOf(relayDir, sessionId, state.question_id, "open"), { force: true });
  }
}

/** 終わった会話の問いを閉じる。確定した結果は、nd ランタイムが送るまで残す */
export async function closeSessionQuestions(relayDir: string, sessionId: string): Promise<void> {
  for (const state of await listQuestions(relayDir)) {
    if (state.session_id !== sessionId) continue;
    await rm(fileOf(relayDir, sessionId, state.question_id, "open"), { force: true });
    await rm(fileOf(relayDir, sessionId, state.question_id, "answer"), { force: true });
  }
}
