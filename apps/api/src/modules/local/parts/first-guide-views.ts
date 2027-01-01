import type { LocalDeps } from "../deps.ts";
import { defaultBranchesWanted, defaultBranchReadsCreate } from "../first-guide-views.ts";

type MachineRoutes = {
  // 最初の 1 件の案内を開いている会話の、既定のブランチの承認の範囲（first-guide-views.ts。#4014）。頼みは読むだけで、結果は行ごとに自分で書く
  readonly defaultBranchesWanted: typeof defaultBranchesWanted;
  readonly defaultBranchReadsCreate: typeof defaultBranchReadsCreate;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({ defaultBranchesWanted, defaultBranchReadsCreate });

// フロントの口は first_guides.get（modules/first-guides）にある
export const handlers = (_deps: LocalDeps) => ({});

export const TARGETLESS_OPERATIONS = [] as const;
