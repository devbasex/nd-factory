import type { SessionCli } from "@nd-factory/contracts/machine-endpoint";
import type { CommandResult } from "../command.ts";
import { exitCodeOf, SCRIPT, sessionNames, Superseded } from "../session-containers.ts";
import { type ManagerDeps, type SessionHost } from "./host.ts";
import type { ContainerFiles } from "./container-files.ts";

// 動いているコンテナの中の NDF と AI とクラウドの CLI を、今の版にする

/** NDF の更新を待つ長さ。中の手順が自分で打ち切る長さの合計より長くする */
const NDF_UPDATE_MS = 10 * 60_000;
/** AI の CLI を最新にするのを待つ長さ。過ぎたら、今ある版で始める */
export const CLI_UPDATE_MS = 15 * 60_000;
/** AI の CLI を最新にする手順を置く場所。始めるときと再開するときに今の版を置いて、root で打つ */
export const CLIS_SCRIPT = "/opt/nd-session/clis.sh";

/** コンテナの中の道具 */
export function createContainerTools(deps: ManagerDeps, { run }: SessionHost, { placed, placeBundle, replaceScript }: ContainerFiles) {
  const { machineId, signal } = deps;

  /** `steps` を順に打つ。どれかが失敗したら、記録に `problem` を残して止め、今ある版で続ける */
  const updateSteps = async (session_id: string, steps: readonly (() => Promise<CommandResult | null>)[], problem: string): Promise<void> => {
    for (const step of steps) {
      const done = await step().catch(() => null);
      if (signal?.aborted === true) throw new Superseded();
      if (done?.code !== 0) {
        deps.onProblem(problem, { session_id, ...exitCodeOf(done) });
        return;
      }
    }
  };

  /** コンテナの中の手順と NDF を新しい版にする。前のイメージから作ったコンテナも、再開で今の手順になる。できなければ、今ある版で続ける */
  const updateNdf = async (sessionId: string): Promise<void> => {
    const { container } = sessionNames(sessionId, machineId);
    await updateSteps(sessionId, [async () => await replaceScript(sessionId), async () => await run(["exec", container, ...SCRIPT, "update-ndf"], NDF_UPDATE_MS)], "session_ndf_not_updated");
  };

  /**
   * Claude Code・Codex の CLI を、配布元の最新の版にする（session-images.md の「AI の CLI を最新にする」）。Kiro は取らない（使うときに Kiro の入口が入れる）。
   * clouds は、渡すシークレットとクラウドの証明に要るクラウドの CLI で、コンテナに無ければ入れる（secrets.md の「クラウドの CLI」）。
   * 前のイメージから作ったコンテナにも、手順（clis.sh）の今の版を置いてから打つ。
   * 最新にできなかったか入れられなかった CLI は前のまま残るので、記録に残して、今ある版で始める
   */
  const updateClis = async (sessionId: string, clouds: readonly SessionCli[]): Promise<void> => {
    const clis = clouds.length === 0 ? [] : (["claude", "codex", ...clouds] as const);
    await updateSteps(sessionId, [async () => await placeBundle(sessionId, "clis_script"), async () => await placed({ name: "session_clis_update", session_id: sessionId, clis: [...clis] })], "session_cli_not_updated");
  };

  return { updateNdf, updateClis };
}
export type ContainerTools = ReturnType<typeof createContainerTools>;
