import { z } from "zod";
import { idOf } from "../ids.ts";
import { okList } from "../operation.ts";
import { type DevContainer, devContainer, DEV_CONTAINERS_MAX } from "../rows/local.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { list, uuid } from "./samples.ts";

// F40: 所有PC の開発コンテナを、未設置のものも含めて並べる（#792。machines.md の「開発コンテナの一覧」）。
// 持ち主が自分のマシンの分だけを読む。ほかの人のものか確かめられないコンテナは、nd ランタイムが名前も数も送らない
const { read } = ownedBy("#792");

// マシン 1 台の一覧。reported_at は nd ランタイムから最後に受けた時刻
const devContainerList = z.strictObject({ machine_id: idOf("mch"), items: z.array(devContainer).max(DEV_CONTAINERS_MAX), reported_at: at });

const MACHINE = `mch_${uuid(0xe201)}` as const;
const container = (n: number, over: Partial<DevContainer>): DevContainer => ({
  docker_container_id: String(n).repeat(64),
  name: `web-app-dev-${n}`,
  source: { kind: "compose", name: "web-app" },
  state: "not_installed",
  ...over,
});

const ITEMS: DevContainer[] = [
  container(1, { name: "web-app-devcontainer", source: { kind: "devcontainer", name: "web-app" }, state: "shown" }),
  container(2, { name: "batch-dev-1", source: { kind: "compose", name: "batch" } }),
  container(3, { name: "legacy-dev-1", source: { kind: "compose", name: "legacy" }, state: "node_missing" }),
  container(4, { name: "docs-dev-1", source: null, state: "read_only" }),
  container(5, { name: "tools-dev-1", source: { kind: "compose", name: "tools" }, state: "stopped" }),
];

export const DEV_CONTAINER_OPERATIONS = [
  // 自分の 1 台のマシンの開発コンテナ。まだ届いていなければ空の一覧（届いて 0 件のときは、items が空の 1 行）
  read("dev_containers.list", ["F40"], {
    item: z.strictObject({ machine_id: idOf("mch") }),
    result: okList(devContainerList),
    rowId: "machine_id",
    examples: { normal: [list([{ machine_id: MACHINE, items: ITEMS, reported_at: "2026-01-02T23:59:00.000Z" }])], edge: [list([])] },
  }),
] as const;
