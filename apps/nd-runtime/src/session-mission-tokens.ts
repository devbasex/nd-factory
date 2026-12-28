import { missionTokenPlain } from "@nd-factory/contracts/machine-endpoint";
import { createProofKeeper, type ProofKeeperDeps } from "./session-proofs.ts";

// 動いているミッションのセッションに渡す、ミッションの証明の受け取りと差し替え（docs/nd-factory/detail/mission-tokens.md）。
// サーバーは動いているセッションにだけ発行するので、始めたと知らせた後に受け取る

export type MissionTokenKeeperDeps = Omit<ProofKeeperDeps<never>, "place"> & {
  /** 証明をセッションのコンテナの置き場へ書く。null なら置き場ごと消す。できたら真 */
  place: (sessionId: string, token: string | null) => Promise<boolean>;
};

export const createMissionTokenKeeper = (deps: MissionTokenKeeperDeps, restored: readonly string[] = []) =>
  createProofKeeper({ purpose: "mission-token", plain: missionTokenPlain }, { ...deps, place: async (sessionId, issued) => await deps.place(sessionId, issued?.token ?? null) }, restored);
