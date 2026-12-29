import { type AreaOperation, type ChannelArea, RPC_ERROR } from "@nd-factory/contracts/runtime-channel";
import type { CommandOutcome } from "@nd-factory/contracts/runtime-channel/command";
import type { DevContainerCommand } from "@nd-factory/contracts/runtime-channel/dev-containers";
import type { CommandResult, CommandRunner, StreamRunner } from "../command.ts";
import type { ChosenScan } from "../dev-container-relay.ts";
import { RpcRefusal } from "../rpc-peer.ts";
import { LABEL, type SessionInstructionParts, type SessionManager } from "../session-containers.ts";
import type { SessionFiles } from "../session-image.ts";
import type { Mask, SessionValues } from "../session-secrets.ts";
import type { StatusReads } from "../session-status.ts";
import type { openTerminalShell } from "../terminal-shell.ts";
import type { ExecStreams } from "./streams.ts";

// Docker の決めた操作の、機能のまとまりごとのファイルが使う形と、相手の確かめ方

export const DOCKER_SHORT_MS = 30_000;
/** セッションのコンテナの利用者（session/base.Dockerfile）。管理者では打たない */
export const SESSION_USER = "node";

/** セッションのコンテナを作り、中身を置く操作（session-containers.ts）が、引数で受けずに本体から取るもの */
export type SessionOperationParts = {
  /** 通常のコンテナを動かしてよいか（storage-recovery.ts の判定） */
  containersAllowed: () => boolean;
  /** 状態ディレクトリ（イメージの組み立ての文脈を置く） */
  dir: string;
  /** コンテナの中の hook が使う配布物 */
  bundlePath: string;
  /** 会話ログの収集コンテナの名前 */
  collectorName: string;
  files: () => Promise<SessionFiles>;
  /** 反映のパイプラインが置いたセッションのイメージ。無ければ null */
  published: string | null;
  values: () => SessionValues;
  /** 指示の手順が本体に頼むもの */
  instructionParts: () => SessionInstructionParts;
};

export type DockerOperationDeps = {
  docker: CommandRunner;
  machineId: string;
  /** セッションへ渡したシークレットの値を伏せる。分からなければ null */
  maskOf: (sessionId: string) => Promise<Mask | null>;
  /** 承認とキューの読み取りが共にする `--status` の出力 */
  statuses: StatusReads;
  /** 開いたままの実行。通り道ごとに持つ */
  streams: ExecStreams;
  /** 標準出力と標準エラーを合わせて読み、後から標準入力へ書ける `docker` */
  stream: StreamRunner;
  /** 端末の口のあるシェルを起こす */
  openShell: typeof openTerminalShell;
  /** NDF の認証の一時のコンテナのひな形と、残っているログインのコンテナの名前 */
  loginContainers: Pick<SessionManager, "authArgs" | "authHoldArgs" | "authExecArgs" | "authHolds">;
  /** 開発コンテナの調べと、決まったコマンドの実行。null は、調べられないか、相手が許したものでない */
  devContainers: { scan: () => Promise<ChosenScan | null>; run: (dockerId: string, command: DevContainerCommand) => Promise<CommandResult | null> };
  sessionParts: SessionOperationParts;
  /** 本体の中で直に行うときに、コマンドの出力を出るたびに受ける */
  onOutput?: (text: string) => void;
  /** 本体の中で直に行うときに、置き場のイメージを取り始めたことを受ける */
  onPull?: () => void;
  /** 本体の中で直に行うときに、手順の出力を伏せずに受ける。見せる前に、呼んだ側が伏せる */
  masksLater?: true;
  /** 通り道が閉じた。打っている途中のコマンドを止める */
  signal: AbortSignal;
};

export type AreaOperations<A extends ChannelArea> = {
  readonly [Name in AreaOperation<A>["name"]]: (deps: DockerOperationDeps, params: Extract<AreaOperation<A>, { name: Name }>) => Promise<unknown>;
};

export const refuse = (message: string): never => {
  throw new RpcRefusal(RPC_ERROR.invalidParams, message);
};

/** 自分のマシンの、役目が `role` のコンテナの ID。無いか違うコンテナなら null。名前は後から別のコンテナを指しうるので、ID で打つ */
export async function ownContainerId({ docker, machineId }: Pick<DockerOperationDeps, "docker" | "machineId">, container: string, role: string): Promise<string | null> {
  const format = `{{.Id}} {{index .Config.Labels "${LABEL}.machine"}} {{index .Config.Labels "${LABEL}.role"}}`;
  const found = await docker(["container", "inspect", "--format", format, container], { timeoutMs: DOCKER_SHORT_MS });
  const [id = "", machine, itsRole] = found.stdout.trim().split(" ");
  return found.code === 0 && id !== "" && machine === machineId && itsRole === role ? id : null;
}

/** コマンドの結果。終わらなかったときは時間切れなどの種類だけを返し、呼んだ側が今までと同じに見分ける */
export async function outcomeOf<T extends CommandResult | null>(running: Promise<T>): Promise<T | Extract<CommandOutcome, { error: string }>> {
  try {
    return await running;
  } catch (error) {
    return { error: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "failed" };
  }
}
