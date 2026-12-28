import type { Handler } from "@nd-factory/core/dispatch";
import type { LocalDeps } from "../deps.ts";
import { consultationHandlers } from "./consultations.ts";
import { createHandlers } from "./creates.ts";
import { listHandlers } from "./lists.ts";
import { nameHandlers } from "./names.ts";
import { pauseHandlers } from "./pauses.ts";
import { queueHandlers } from "./queues.ts";
import { resumeHandlers } from "./resumes.ts";
import { runHandlers } from "./runs.ts";
import { secretHandlers } from "./secrets.ts";
import { stopHandlers } from "./stops.ts";

// 領域ごとの操作の表を 1 つにまとめる。今ある領域に操作を足すときは、その領域のファイルの表に足す

export const sessionContainersHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  ...listHandlers(deps),
  ...createHandlers(deps),
  ...stopHandlers(deps),
  ...resumeHandlers(deps),
  ...pauseHandlers(deps),
  ...nameHandlers(),
  ...secretHandlers(deps),
  ...consultationHandlers(deps),
  ...runHandlers(),
  ...queueHandlers(deps),
});
