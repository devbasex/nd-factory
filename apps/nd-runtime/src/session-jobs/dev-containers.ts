import { collectResponse } from "@nd-factory/contracts/machine-endpoint";
import type { DevContainer } from "@nd-factory/contracts/rows/local";
import type { AreaJobs } from "@nd-factory/contracts/runtime-channel";
import { commandOutcome } from "@nd-factory/contracts/runtime-channel/command";
import { type DevContainerCommand, type DevContainersFound, devContainersFound } from "@nd-factory/contracts/runtime-channel/dev-containers";
import type { SessionJobsDeps, UnknownResults } from "./area.ts";

// 開発コンテナの範囲の仕事。一覧の組み立てと、会話の読み取り・答えと文の受け渡し（docs/nd-factory/detail/dev-containers.md の「どこで読み、どこで決めるか」）。
// 開発コンテナの中で打つのは、Docker の決めた操作で頼む。だれのコンテナで何を打ってよいかは、本体が決める

/** 決めた操作 1 つを待つ長さ。中で打つコマンドは、それぞれの上限で先に終わる */
const OPERATION_MS = 120_000;

export function createJobs({ operate, signal }: SessionJobsDeps): AreaJobs<"dev_containers"> {
  /** 行えないか、答えの形が違えば null。止める合図のほかでは投げない */
  const orNull = async <T>(work: () => Promise<T>): Promise<T | null> => {
    try {
      return await work();
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  };
  /** 開発コンテナで決まったコマンドを打ち、標準出力を返す。断られたか、失敗すれば null */
  const run = async (docker_container_id: string, command: DevContainerCommand): Promise<string | null> =>
    await orNull(async () => {
      const outcome = commandOutcome.parse(await operate({ name: "dev_container_exec", docker_container_id, command }, OPERATION_MS));
      return "error" in outcome || outcome.code !== 0 ? null : outcome.stdout;
    });
  /** 持ち主の選びのとおりに置くか消し、終えた後の一覧の 1 件を返す */
  const settle = async (item: DevContainer, chosen: DevContainersFound["chosen"]): Promise<DevContainer> => {
    const choice = chosen.find((c) => c.docker_container_id === item.docker_container_id);
    if (choice === undefined) return item;
    const { container_id, settled, shown } = choice;
    const done = settled || (await run(item.docker_container_id, { kind: shown ? "install" : "uninstall" })) !== null;
    if (shown && !done) return { ...item, state: "install_failed" };
    // 消せない間は、表示中のままにする
    return shown || !done ? { ...item, state: "shown", container_id } : item;
  };
  return {
    list_dev_containers: async () => {
      const found = await orNull(async () => devContainersFound.parse(await operate({ name: "dev_containers" }, OPERATION_MS)));
      return found && { listed: await Promise.all(found.listed.map((item) => settle(item, found.chosen))), unreadable: found.unreadable };
    },
    ask_dev_container: async ({ docker_container_id, request }) => {
      const text = await run(docker_container_id, { kind: "collect", request });
      return text === null ? null : await orNull(async () => collectResponse.parse(JSON.parse(text)));
    },
  };
}

// 置く・消す・文を渡すのは、くり返しても同じ結果になる
export const UNKNOWN_RESULTS: UnknownResults<"dev_containers"> = {};
