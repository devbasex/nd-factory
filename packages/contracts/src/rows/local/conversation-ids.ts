import { z } from "zod";
import { idOf } from "../../ids.ts";

// 会話を指す ID の形と、問いの答えの形

// ラッパーの ID（セッションファイルの名前の元）
export const WRAPPER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const wrapperId = z.string().regex(WRAPPER_ID_PATTERN);

// コンテナの ID。セッションのコンテナか開発コンテナを指す。host は、PC のシェルの会話を扱っていた版（0.2 台までの nd ランタイム）が使った値なので受けない
export const HOST_CONTAINER_ID = "host";
export const CONTAINER_ID_PATTERN = /^(?!host$)[a-z0-9][a-z0-9_.-]{0,63}$/;
export const containerId = z.string().regex(CONTAINER_ID_PATTERN);
// nd ランタイムが作るセッションのコンテナの ID か。ほかの会話のコンテナは、利用者の開発コンテナ
export const isSessionContainer = (id: string): boolean => idOf("ses").safeParse(id).success;
// 会話へ、フロントから送信と回答ができるか。開発コンテナの会話は、持ち主が PC で許したときだけ（dev-containers.md の「開発コンテナへの送信と回答」）。API の断りと、フロントの要対応・件数・答える欄が使う
export const acceptsScreenInput = (machine: { readonly dev_container_input?: boolean | undefined }, containerId: string): boolean => isSessionContainer(containerId) || machine.dev_container_input === true;

// サブエージェントの会話のエージェントの ID（ソートキーの区切りの # と重ならない。Claude Code の今の ID は 17 字の英数字）
export const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const agentId = z.string().regex(AGENT_ID_PATTERN);

// 会話ログの ID（絶対パスの SHA-256 の先頭 16 字の 16 進と、世代の番号を - でつないだ文字列）
export const FILE_ID_PATTERN = /^[0-9a-f]{16}-\d{1,9}$/;
export const fileId = z.string().regex(FILE_ID_PATTERN);

// 開いている問い（AskUserQuestion）の ID（問いの中身の要約値 32 字と、問いが開いた時刻のミリ秒を - でつないだ文字列。local-question.ts）。
// 時刻は、同じ会話で同じ中身の問いがもう一度出たときに見分けるために付ける
export const QUESTION_ID_PATTERN = /^[0-9a-f]{32}-\d{1,16}$/;
export const questionId = z.string().regex(QUESTION_ID_PATTERN);
// 1 つの会話で同時に開いている問いの数の上限
export const OPEN_QUESTIONS_MAX = 16;
// 問いごとの答えの文。問いの並びの順（AskUserQuestion の問いは 1 回に 4 つまで）。複数選択の答えは、フロントがコンマでつなぐ
// 答えの文 1 つの長さの上限（字）。フロントの文の欄も、この値で切る
export const INPUT_ANSWER_MAX = 4_000;
const inputAnswer = z.string().min(1).max(INPUT_ANSWER_MAX);
export const inputAnswers = z.array(inputAnswer).max(4);
// セッションを始めるときに添える、最初の文。始めた会話へ 1 つの会話の文として送るので、答えの文 1 つと同じ形にする
export const firstMessage = inputAnswer;
export const questionAnswers = inputAnswers.min(1);
