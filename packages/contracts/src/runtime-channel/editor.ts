import { z } from "zod";
import { idOf } from "../ids.ts";
import { commandArgs, commandCwd, commandName } from "./command.ts";

// 通り道の形のうち、エディターの範囲。セッションのコンテナのコマンドと出し入れを続ける実行（ストリーム）を持つ

export const JOBS = {} as const;

// 1 回に運ぶ中身（base64）
const chunk = z.base64().max(1_400_000);
const streamId = z.int().min(1);

export const OPERATIONS = [
  // セッションのコンテナの中で、セッションの利用者としてコマンドを打ち、標準入出力を開いたままにする。
  // 標準エラーは読まない。`ndf` は、失敗の出力からシークレットの値を伏せられないので、ここでは打てない（session_exec で打つ）
  z.strictObject({ name: z.literal("session_stream_open"), session_id: idOf("ses"), command: commandName.refine((name) => name !== "ndf"), args: commandArgs, cwd: commandCwd.optional() }),
  // 標準入力へ書く。書き終えるまで答えない。end は、これで標準入力を閉じる
  z.strictObject({ name: z.literal("session_stream_write"), stream_id: streamId, data: chunk, end: z.boolean() }),
  // 標準出力の続きを読む。出るまで待つ
  z.strictObject({ name: z.literal("session_stream_read"), stream_id: streamId }),
  // コマンドを止める。もう終わっていてもよい
  z.strictObject({ name: z.literal("session_stream_close"), stream_id: streamId }),
] as const;

export const streamOpened = z.strictObject({ stream_id: streamId });
export type StreamOpened = z.infer<typeof streamOpened>;
// data が null なら、標準出力が終わった。番号はもう使えない
export const streamRead = z.strictObject({ data: chunk.nullable() });
export type StreamRead = z.infer<typeof streamRead>;
