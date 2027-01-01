import type { LocalInputRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { LocalDeps } from "../deps.ts";
import { frontAsks } from "../front-asks.ts";
import { frontInputs } from "../front-inputs.ts";
import { localInputImagesCreateHandler, removeImages } from "../input-images.ts";
import { hasInputs, inputResultsCreate, inputsList, localInputsCreateHandler, localInputsInterruptHandler, localInputsListHandler, localInputsWithdrawHandler } from "../inputs.ts";
import { messageResume } from "../session-containers/message-resumes.ts";
import { wakeMachines } from "../wake.ts";

type MachineRoutes = {
  readonly hasInputs: typeof hasInputs;
  // 照らし（#4009）の、文と答えの側の読み手
  readonly frontInputs: typeof frontInputs;
  // 直らない食い違いを頼む会話と、頼む文の書き込みを返す。自分では書かない
  readonly frontAsks: typeof frontAsks;
  // images は、呼んだ nd ランタイムが画像を受け取れるか
  readonly inputsList: (db: Db, machineId: Id<"mch">, body: unknown, nowMs: number, images: boolean, cancels: boolean) => ReturnType<typeof inputsList>;
  readonly inputResultsCreate: typeof inputResultsCreate;
  // 終わった入力の画像を一時置き場から消す。結果の書き込みが確定した後に呼ぶ
  readonly removeInputImages: (ended: readonly LocalInputRow[]) => Promise<void>;
  readonly wakeForInput: (db: Db, ownerId: Id<"usr">, machineId: string) => Promise<unknown>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  hasInputs,
  frontInputs,
  frontAsks,
  inputsList: (db, machineId, body, nowMs, images, cancels) => inputsList(db, machineId, body, nowMs, images ? (deps.images ?? null) : null, cancels),
  inputResultsCreate,
  removeInputImages: (ended) => removeImages(deps.images, ended),
  wakeForInput: (db, ownerId, machineId) => wakeMachines(deps, db, ownerId, { type: "input", machineId }),
});

export const handlers = (deps: LocalDeps) => ({
  "local_inputs.list": localInputsListHandler(deps),
  "local_inputs.create": localInputsCreateHandler(deps, messageResume),
  "local_inputs.withdraw": localInputsWithdrawHandler(deps),
  "local_inputs.interrupt": localInputsInterruptHandler(deps),
  "local_input_images.create": localInputImagesCreateHandler(deps),
});

export const TARGETLESS_OPERATIONS = ["local_inputs.list", "local_inputs.create", "local_inputs.withdraw", "local_inputs.interrupt", "local_input_images.create"] as const;
