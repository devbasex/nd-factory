import type { DevContainersFound } from "@nd-factory/contracts/runtime-channel/dev-containers";
import { type AreaOperations, outcomeOf, refuse } from "./area.ts";

// 開発コンテナの範囲の、Docker の決めた操作。相手が持ち主のものか、表示を始めたものかは、本体の開発コンテナの係（dev-watch.ts）が決める

export const OPERATIONS: AreaOperations<"dev_containers"> = {
  dev_containers: async ({ devContainers }): Promise<DevContainersFound> => {
    const scan = await devContainers.scan();
    if (scan === null) throw new Error("開発コンテナを調べられません");
    return { listed: [...scan.listed], chosen: [...scan.chosen], unreadable: scan.excluded.flatMap(({ id, reason }) => (reason === "unreadable" ? [id] : [])) };
  },
  dev_container_exec: async ({ devContainers }, { docker_container_id, command }) => {
    const outcome = await outcomeOf(devContainers.run(docker_container_id, command));
    return outcome ?? refuse("持ち主が会話の表示を始めた開発コンテナではありません");
  },
};
