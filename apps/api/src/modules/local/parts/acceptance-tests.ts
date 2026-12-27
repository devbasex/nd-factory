import { acceptanceDeliveredWrites } from "../acceptance-starts.ts";
import { acceptanceTestHandlers, acceptanceTestsCreate, acceptanceTestsWanted } from "../acceptance-tests.ts";
import type { LocalDeps, WithoutDeps } from "../deps.ts";

type MachineRoutes = {
  // 受け入れテストの一覧（acceptance-tests.ts。#2520）。送ってほしい一覧を選び、知らせに無くなったリポジトリの一覧は自分で消す。受け取りは書き込みを返す
  readonly acceptanceTestsWanted: WithoutDeps<typeof acceptanceTestsWanted>;
  readonly acceptanceTestsCreate: WithoutDeps<typeof acceptanceTestsCreate>;
  readonly acceptanceDeliveredWrites: typeof acceptanceDeliveredWrites;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  acceptanceTestsWanted: (...args) => acceptanceTestsWanted(deps, ...args),
  acceptanceTestsCreate: (...args) => acceptanceTestsCreate(deps, ...args),
  acceptanceDeliveredWrites,
});

export const handlers = (deps: LocalDeps) => acceptanceTestHandlers(deps);

export const TARGETLESS_OPERATIONS = ["acceptance_tests.list", "acceptance_tests.start"] as const;
