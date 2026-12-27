import { z } from "zod";
import { collectRequest, projectDocumentPlace } from "../operations/machine-endpoint.ts";
import { DEV_CONTAINERS_MAX, devContainer } from "../rows/local.ts";

// 通り道の形のうち、開発コンテナの範囲。開発コンテナは利用者のもので、管理者や Docker のソケットを持ちうるので、コマンドを自由に渡させない

export const JOBS = {} as const;

const dockerId = devContainer.shape.docker_container_id;
// 開発コンテナの中で打てる、決まったコマンド。中身は本体が組む
const devContainerCommand = z.discriminatedUnion("kind", [
  // 配布物と hook を置く・置いたものを消す
  z.strictObject({ kind: z.literal("install") }),
  z.strictObject({ kind: z.literal("uninstall") }),
  // 会話を読む・会話へ答えと文と画像を置く
  z.strictObject({ kind: z.literal("collect"), request: collectRequest.refine(({ op }) => op === "collect" || op === "answer" || op === "message" || op === "image") }),
  // 共有文書の置き場と `nd-doc` を置く
  z.strictObject({ kind: z.literal("place_documents"), places: z.array(projectDocumentPlace) }),
]);
export type DevContainerCommand = z.infer<typeof devContainerCommand>;

export const OPERATIONS = [
  // 持ち主のものと確かめた開発コンテナの一覧。確かめられないものは、名前も数も返さない
  z.strictObject({ name: z.literal("dev_containers") }),
  // 持ち主が会話の表示を始めた開発コンテナの中で、決まったコマンドを打つ。結果は commandOutcome
  z.strictObject({ name: z.literal("dev_container_exec"), docker_container_id: dockerId, command: devContainerCommand }),
] as const;

export const devContainersFound = z.strictObject({
  listed: z.array(devContainer).max(DEV_CONTAINERS_MAX),
  // 持ち主のものだが、中を一時的に見られなかったコンテナの ID
  unreadable: z.array(dockerId),
});
export type DevContainersFound = z.infer<typeof devContainersFound>;
