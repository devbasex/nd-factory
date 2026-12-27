import type { SessionCli } from "@nd-factory/contracts/machine-endpoint";
import { type CommandResult, receiveFile } from "../command.ts";
import { readSessionFiles } from "../session-image.ts";
import { SCRIPT, SHORT_MS, Superseded } from "../session-containers.ts";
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
export function createContainerTools(deps: ManagerDeps, { run }: SessionHost, { replaceScript }: ContainerFiles) {
  const { docker, signal } = deps;

  /** `steps` を順に打つ。どれかが失敗したら、記録に `problem` を残して止め、今ある版で続ける */
  const updateSteps = async (steps: readonly (() => Promise<CommandResult>)[], problem: string): Promise<void> => {
    for (const step of steps) {
      const done = await step().then((result) => result.code === 0, () => false);
      if (signal?.aborted === true) throw new Superseded();
      if (!done) {
        deps.onProblem(problem);
        return;
      }
    }
  };

  /** コンテナの中の手順と NDF を新しい版にする。前のイメージから作ったコンテナも、再開で今の手順になる。できなければ、今ある版で続ける */
  const updateNdf = async (container: string): Promise<void> => {
    await updateSteps([async () => await replaceScript(container), async () => await run(["exec", container, ...SCRIPT, "update-ndf"], NDF_UPDATE_MS)], "session_ndf_not_updated");
  };

  /** CLI を用意する手順（clis.sh）の今の版を、コンテナへ置く。前のイメージから作ったコンテナにも、今の手順を置いて打つ */
  const placeClisScript = async (container: string): Promise<CommandResult> => {
    const text = (deps.files ?? (await readSessionFiles()))["clis.sh"];
    return await docker(["exec", "--interactive", "--user", "0", container, "sh", "-c", receiveFile("644"), "sh", CLIS_SCRIPT, String(Buffer.byteLength(text))], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) });
  };

  /**
   * Claude Code・Codex の CLI を、配布元の最新の版にする（session-images.md の「AI の CLI を最新にする」）。Kiro は取らない（使うときに Kiro の入口が入れる）。
   * clouds は、渡すシークレットとクラウドの証明に要るクラウドの CLI で、コンテナに無ければ入れる（secrets.md の「クラウドの CLI」）。
   * 最新にできなかったか入れられなかった CLI は前のまま残るので、記録に残して、今ある版で始める
   */
  const updateClis = async (container: string, clouds: readonly SessionCli[]): Promise<void> => {
    await updateSteps([async () => await placeClisScript(container), async () => await run(["exec", "--user", "0", container, "bash", CLIS_SCRIPT, ...(clouds.length === 0 ? [] : ["claude", "codex", ...clouds])], CLI_UPDATE_MS)], "session_cli_not_updated");
  };

  /**
   * 動いているコンテナへ、後から渡す組を使うのに要るクラウドの CLI を入れる。コンテナは作り直さず、会話も止めない。
   * 入っていれば clis.sh が何もしない。入れられなかった CLI を返す
   */
  const ensureCloudClis = async (container: string, clouds: readonly SessionCli[]): Promise<SessionCli[]> => {
    if (clouds.length === 0) return [];
    const placed = await placeClisScript(container).then((result) => result.code === 0, () => false);
    const missing: SessionCli[] = [];
    for (const cli of clouds) {
      const done = placed && (await run(["exec", "--user", "0", container, "bash", CLIS_SCRIPT, cli], CLI_UPDATE_MS).then((result) => result.code === 0, () => false));
      if (!done) missing.push(cli);
    }
    return missing;
  };

  return { updateNdf, updateClis, ensureCloudClis };
}
export type ContainerTools = ReturnType<typeof createContainerTools>;
