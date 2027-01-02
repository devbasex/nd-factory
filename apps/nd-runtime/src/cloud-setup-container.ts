import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import type { CommandResult, CommandRunner, StreamProcess, StreamRunner } from "./command.ts";
import { SECRETS_DIR } from "./development-api.ts";
import { cloudSetupContainer, type SessionManager } from "./session-containers.ts";
import { CLI_UPDATE_MS, CLIS_SCRIPT } from "./session-manager/container-tools.ts";

// クラウドの自動設定の、準備のコンテナ（docs/nd-factory/detail/secrets.md の「自動設定の準備のコンテナ」）。
// ログインは、メモリの上の置き場（HOME）だけに書く。打ったコマンドの出力は呼び手に返すだけで、ログに書かない

/** コンテナを起こす・消す・ログインを外すのを待つ長さ */
const SHORT_MS = 60_000;
/** CLI ごとの、コンテナの中の名前 */
const CLI: Readonly<Record<CloudName, string>> = { aws: "aws", gcp: "gcloud" };

// どのクラウドの準備かを知らなくても外せるよう、入っている CLI の分をすべて外す
const LOG_OUT = `
code=0
if command -v aws > /dev/null; then
  aws logout || code=1
  aws sso logout || code=1
fi
if command -v gcloud > /dev/null && [ -n "$(gcloud auth list --format='value(account)')" ]; then
  gcloud auth revoke --all || code=1
fi
exit "$code"
`;

export type SetupContainerDeps = {
  readonly docker: CommandRunner;
  readonly stream: StreamRunner;
  readonly containers: Pick<SessionManager, "cloudSetupArgs">;
  readonly onProblem: (reason: string) => void;
};
type ExecOptions = { readonly input?: string; readonly env?: Readonly<Record<string, string>>; readonly timeoutMs: number; readonly signal?: AbortSignal; readonly onOutput?: (text: string) => void };

export type SetupContainer = ReturnType<typeof createSetupContainer>;
/** 準備 1 つのコンテナ。`region` は、AWS の CLI が使うリージョン */
export function createSetupContainer({ docker, stream, containers, onProblem }: SetupContainerDeps, setupId: string, region = "us-east-1") {
  const name = cloudSetupContainer(setupId);
  const execArgs = (command: readonly string[], env: Readonly<Record<string, string>> = {}): string[] => {
    const values = { HOME: SECRETS_DIR, TMPDIR: SECRETS_DIR, AWS_PAGER: "", AWS_REGION: region, ...env };
    return ["exec", "--interactive", name, "env", ...Object.entries(values).map(([key, value]) => `${key}=${value}`), ...command];
  };
  const exec = async (command: readonly string[], { env, ...opts }: ExecOptions): Promise<CommandResult> => await docker(execArgs(command, env), opts);

  return {
    /** コンテナを起こす。起こせたら真。途中で止めると、消した後に現れることがあるので、止める合図を渡さない */
    open: async (seconds: number): Promise<boolean> => (await docker(await containers.cloudSetupArgs(name, seconds), { timeoutMs: SHORT_MS })).code === 0,
    /** クラウドの CLI の最新の版を入れる。入ったら真 */
    installCli: async (cloud: CloudName, signal: AbortSignal): Promise<boolean> => (await docker(["exec", "--user", "0", name, "bash", CLIS_SCRIPT, CLI[cloud]], { timeoutMs: CLI_UPDATE_MS, signal })).code === 0,
    exec,
    /** 出力を読みながら標準入力へ書けるコマンドを起こす */
    start: (command: readonly string[]): StreamProcess => stream(execArgs(command)),
    /** ログインを外してから、コンテナを消す。外せなくても消す。消せなければ投げる。もう無ければ何もしない */
    close: async (): Promise<void> => {
      const out = await exec(["bash", "-s"], { input: LOG_OUT, timeoutMs: SHORT_MS }).catch(() => null);
      const isGone = (result: CommandResult | null): boolean => result !== null && /no such container/i.test(result.stderr);
      if (out?.code !== 0 && !isGone(out)) onProblem("cloud_setup_not_logged_out");
      const removed = await docker(["rm", "--force", name], { timeoutMs: SHORT_MS });
      if (removed.code !== 0 && !isGone(removed)) throw new Error("docker rm");
    },
  };
}
