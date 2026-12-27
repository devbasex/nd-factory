import { z } from "zod";
import { collectRequest, collectResponse, projectDocumentPlace } from "../operations/machine-endpoint.ts";
import { DEV_CONTAINERS_MAX, devContainer } from "../rows/local.ts";
import { containerId } from "../rows/local/conversation-ids.ts";

// 通り道の形のうち、開発コンテナの範囲。開発コンテナは利用者のもので、管理者や Docker のソケットを持ちうるので、コマンドを自由に渡させない

const dockerId = devContainer.shape.docker_container_id;
const listed = z.array(devContainer).max(DEV_CONTAINERS_MAX);
// 持ち主のものだが、中を一時的に見られなかったコンテナの ID
const unreadable = z.array(dockerId);
// 会話を読む・会話へ答えと文と画像を置く頼み
const talkRequest = collectRequest.refine(({ op }) => op === "collect" || op === "answer" || op === "message" || op === "image");

export const JOBS = {
  // 開発コンテナの一覧を組み立てる。持ち主の選びのとおりに配布物と hook を置くか消し、終えた後の状態を付ける。調べられなければ null
  list_dev_containers: { params: z.strictObject({}), result: z.strictObject({ listed, unreadable }).nullable() },
  // 開発コンテナ 1 つの会話を読むか、答えと文と画像を渡す。できなければ null
  ask_dev_container: { params: z.strictObject({ docker_container_id: dockerId, request: talkRequest }), result: collectResponse.nullable() },
} as const;

// 開発コンテナの中で打てる、決まったコマンド。中身は本体が組む
const devContainerCommand = z.discriminatedUnion("kind", [
  // 配布物と hook を置く・置いたものを消す
  z.strictObject({ kind: z.literal("install") }),
  z.strictObject({ kind: z.literal("uninstall") }),
  // 会話を読む・会話へ答えと文と画像を置く
  z.strictObject({ kind: z.literal("collect"), request: talkRequest }),
  // 共有文書の置き場と `nd-doc` を置く
  z.strictObject({ kind: z.literal("place_documents"), places: z.array(projectDocumentPlace) }),
]);
export type DevContainerCommand = z.infer<typeof devContainerCommand>;

export const OPERATIONS = [
  // 持ち主のものと確かめた開発コンテナの一覧と、持ち主の選び。確かめられないものは、名前も数も返さない
  z.strictObject({ name: z.literal("dev_containers") }),
  // 持ち主が会話の表示を始めた開発コンテナの中で、決まったコマンドを打つ。結果は commandOutcome
  z.strictObject({ name: z.literal("dev_container_exec"), docker_container_id: dockerId, command: devContainerCommand }),
] as const;

export const devContainersFound = z.strictObject({
  listed,
  unreadable,
  // 持ち主が会話の表示を選んだか、やめたコンテナ。container_id は会話のコンテナの ID、settled は選びのとおりに置き終えたか消し終えたか
  chosen: z.array(z.strictObject({ docker_container_id: dockerId, container_id: containerId, shown: z.boolean(), settled: z.boolean() })).max(DEV_CONTAINERS_MAX),
});
export type DevContainersFound = z.infer<typeof devContainersFound>;
