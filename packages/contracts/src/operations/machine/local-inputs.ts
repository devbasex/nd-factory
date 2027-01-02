import { z } from "zod";
import { idOf } from "../../ids.ts";
import { containerId, INPUT_IMAGES_MAX, inputAnswers, inputFailure, inputImageFacts, inputOrigin, inputQuestionId, reportedInputCause, reportedInputHeld, sessionNumber, wrapperId } from "../../rows/local.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { batchItemResult, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#400");

export const LOCAL_INPUTS_OPERATIONS = [
  self("machine", "machine.local_inputs.list", "write", PERIODIC),
  self("machine", "machine.local_input_results.create", "write", PERIODIC),
] as const;

// ---- 手元の入力（フロントからの、問いへの答えと会話の文。#400・#401） ----

// 1 回に渡す入力と、1 回に受ける結果の数の上限
export const INPUT_BATCH_MAX = 16;

// messages は会話の文を、interrupts は応答の停止を、origins はエージェントが組んだ会話の文（出所の付いた文）を受け取れる nd ランタイムだけが付ける。
// 付けない前の版には返さない。前の版は出所を読めず、人の印を付けて渡してしまう（#1085）。commands は、許す命令を端末へ打ち込める nd ランタイムだけが付ける。
// session_messages は、別のセッションから届いた文（origin が session_message）を読める nd ランタイムだけが付ける。前の版は知らない出所で応答の全体を読めなくなるので、付けない版には返さない。
// acceptance_tests は、受け入れテストの依頼の文（origin が acceptance_start か acceptance_drop）を読める nd ランタイムだけが付ける。理由は session_messages と同じで、付けない版には返さない。
// message_failures は、別のセッションへ送った文が渡らなかったことの知らせ（origin が session_message_failed）を読める nd ランタイムだけが付ける。理由は session_messages と同じで、付けない版には返さない。
// connector_auth は、コネクタの認証の結果の知らせ（origin が connector_auth）を読める nd ランタイムだけが付ける。理由は session_messages と同じで、付けない版には返さない
export const inputsRequest = z.strictObject({ messages: z.literal(true).optional(), interrupts: z.literal(true).optional(), origins: z.literal(true).optional(), commands: z.literal(true).optional(), session_messages: z.literal(true).optional(), acceptance_tests: z.literal(true).optional(), message_failures: z.literal(true).optional(), connector_auth: z.literal(true).optional() });

// 渡す前（pending）と、渡し始めて結果を受けていない（claimed）入力を、古い順に返す。会話の文は、会話ごとに最も古い 1 つだけを返す
export const machineInput = z.strictObject({
  input_id: idOf("inp"),
  container_id: containerId,
  session_id: wrapperId,
  question_id: inputQuestionId,
  answers: inputAnswers,
  // 画像を添えた会話の文にだけ付く、並びの順の画像。url は期限付きの取り出し先で、ログに出さない
  images: z.array(z.strictObject({ image_id: idOf("img"), ...inputImageFacts, url: z.string().min(1) })).min(1).max(INPUT_IMAGES_MAX).optional(),
  // 応答の停止にだけ付く
  interrupt: z.literal(true).optional(),
  // 応答の停止にだけ付く、先に取り消す会話の文の ID。会話に渡っていなければその文だけを外し、渡っていれば、その文を読んだ応答を止める
  message_id: idOf("inp").optional(),
  // 許す命令の文にだけ付く。nd ランタイムは hook へ置かず、端末へ打ち込む（machine-inputs.md の「端末へ打ち込む決まり」）
  command: z.literal(true).optional(),
  // エージェントが組んだ会話の文にだけ付く。nd ランタイムは、人の印でなくエージェントの印を頭に付ける
  origin: inputOrigin.optional(),
  // 別のセッションから届いた文にだけ付く、送り元の短いセッション ID の番号。頭の 1 行に書く
  from_short_id: sessionNumber.optional(),
  state: z.enum(["pending", "claimed"]),
});
export type MachineInput = z.infer<typeof machineInput>;

export const inputsResponse = z.strictObject({
  inputs: z.array(machineInput).max(INPUT_BATCH_MAX),
  // 会話の文の頭に添える、持ち主の呼び名。会話の文があるときだけ載せる
  owner_name: z.string().min(1).max(64).optional(),
  request_interval_seconds: requestIntervalSeconds,
});

// claimed は手元へ渡す直前に記す（記した後は取り下げられない）。failed は、渡す時点で問いが閉じていたか、会話が受け取れない。
// pending は、渡し始めたが渡らなかったと分かったときに渡す前へ戻す
// withdrawn も会話の文だけが使い、フロントで取り消した文を、会話に渡る前に外したときに記す
// failure は、渡せなかった会話の文か答えにだけ付ける。cause は、failure が not_delivered のときの、何で止まったか
// held は、渡せずに待たせている会話の文か答えを pending で知らせるときに付ける理由。渡す前の文にも送れ、理由が変わるたびに送る。付けない pending は、前の理由を消す
export const inputResult = z.strictObject({ input_id: idOf("inp"), state: z.enum(["claimed", "delivered", "failed", "pending", "withdrawn"]), failure: inputFailure.optional(), cause: reportedInputCause.optional(), held: reportedInputHeld.optional() });
export type InputResult = z.infer<typeof inputResult>;
export const inputResultsRequest = z.strictObject({ results: z.array(inputResult).min(1).max(INPUT_BATCH_MAX) });

// 結果ごとの扱い。closed は今の状態と合わない（取り下げた・期限で消えた）もので、nd ランタイムはその入力を渡さずに捨てる
export const inputResultsResponse = z.strictObject({ results: z.array(batchItemResult).max(INPUT_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });
