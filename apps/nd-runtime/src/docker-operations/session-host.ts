import type { SessionOutcome } from "@nd-factory/contracts/runtime-channel/session-containers";
import type { CommandResult } from "../command.ts";
import { RpcRefusal } from "../rpc-peer.ts";
import { SessionFailure, sessionNames, Stalled } from "../session-containers.ts";
import { sessionImageTags } from "../session-image.ts";
import { createSessionHost } from "../session-manager/host.ts";
import { PROJECT_IMAGE_NAME } from "../project-image.ts";
import type { DockerOperationDeps } from "./area.ts";

// セッションのコンテナの範囲の操作に共通する守りと、失敗の返し方

export const DONE: CommandResult = { code: 0, stdout: "", stderr: "" };

/** `docker` の呼び出し。セッションの管理と同じ守り（ラベルの確かめ・引数の検査・失敗の種類）を通す */
export const hostOf = ({ docker, machineId, signal }: Pick<DockerOperationDeps, "docker" | "machineId"> & { readonly signal?: AbortSignal | undefined }) => createSessionHost({ docker, machineId, signal, onProblem: () => undefined });

/** 操作の結果。打てなかったか途中でやめたときは、種類と理由にする。引数の断りはそのまま投げ、通り道の断りの数に入れる */
export async function settled<T>(work: () => Promise<T>): Promise<T | Exclude<SessionOutcome, CommandResult>> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RpcRefusal) throw error;
    if (error instanceof SessionFailure) return { error: error.code, text: error.text };
    if (error instanceof Stalled) return { error: "stalled", text: "" };
    return { error: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "failed", text: "" };
  }
}

/** 通常のコンテナを動かしてよいかの判定。`docker create` は実行器の判定（guardDocker）に当たらないので、作る操作もここで断る */
export function mustBeAllowed({ sessionParts }: DockerOperationDeps): void {
  if (!sessionParts.containersAllowed()) throw new SessionFailure("storage_reserving", "");
}

/** マウントするボリュームが、このマシンの `owner` のものか。無いまま動かすと、Docker がラベルの無いボリュームを作る */
export async function mustOwnVolume(deps: DockerOperationDeps, name: string, owner: string): Promise<void> {
  if ((await hostOf(deps).inspect("volume", name, owner)) === null) throw new SessionFailure("container_failed", `ボリューム ${name} がありません`);
}
export const mustOwnAuth = async (deps: DockerOperationDeps): Promise<void> => await mustOwnVolume(deps, sessionNames("", deps.machineId).auth, "shared");

/** 共通のイメージのタグ */
export const commonImage = async ({ sessionParts }: DockerOperationDeps): Promise<string> => sessionImageTags(await sessionParts.files()).session;
/** プロジェクトのイメージのタグ。頼む側が渡すのは要約値だけで、名前は本体が付ける */
export const projectImage = (digest: string): string => `${PROJECT_IMAGE_NAME}:${digest}`;
