import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { messagesCreate } from "../accept.ts";
import { changeMarksGetHandler } from "../change-marks.ts";
import { retentionOf } from "../consultations.ts";
import type { LocalDeps } from "../deps.ts";
import { localMessagesListHandler, localSessionsListHandler } from "../reads.ts";
import { buildSessionWrites, machineStatusWrites, listSessionRows, requestIntervalOf } from "../rows.ts";

type MachineRoutes = {
  // チャンクの受け取り。受けるチャンクの書き込みとマシンの行に重ねる列を返す
  readonly messagesCreate: typeof messagesCreate;
  // 会話を残す長さ。下の 2 つに渡す
  readonly retentionOf: typeof retentionOf;
  readonly buildSessionWrites: typeof buildSessionWrites;
  readonly machineStatusWrites: typeof machineStatusWrites;
  // 前からある会話の行を、一覧の索引に載せる
  readonly listSessionRows: typeof listSessionRows;
  // 応答の request_interval_seconds。フロントを見ている間は 2、そうでなければ 60
  readonly intervalFor: (db: Db, ownerId: Id<"usr">, nowMs: number) => Promise<2 | 60>;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  messagesCreate,
  retentionOf,
  buildSessionWrites,
  machineStatusWrites,
  listSessionRows,
  intervalFor: requestIntervalOf,
});

export const handlers = (deps: LocalDeps) => ({
  "local_sessions.list": localSessionsListHandler(deps),
  "local_messages.list": localMessagesListHandler(deps),
  "change_marks.get": changeMarksGetHandler(deps),
});

export const TARGETLESS_OPERATIONS = ["local_sessions.list", "local_messages.list", "change_marks.get"] as const;
