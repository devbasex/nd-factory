import { z } from "zod";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { devContainer, DEV_CONTAINERS_MAX } from "../rows/local.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { list, uuid } from "./samples.ts";

// F40: 所有PC の開発コンテナを、未設置のものも含めて並べる（#792。dev-containers.md）。
// 持ち主が自分のマシンの分だけを読む。ほかの人のものか確かめられないコンテナは、nd ランタイムが名前も数も送らない
const { read } = ownedBy("#792");
const { human } = ownedBy("#793");

// requested は、持ち主が選び、nd ランタイムがまだ済ませていないこと（show 表示を始める・hide 表示をやめる）
const devContainerItem = devContainer.extend({ requested: z.enum(["show", "hide"]).nullable() });
type DevContainerItem = z.infer<typeof devContainerItem>;

const SHOW_FIELDS = z.strictObject({ show: z.boolean() });

// マシン 1 台の一覧。remaining は上限で切って items に入れなかった残りの数で、切っていなければ無い。reported_at は nd ランタイムから最後に受けた時刻
const devContainerList = z.strictObject({ machine_id: idOf("mch"), items: z.array(devContainerItem).max(DEV_CONTAINERS_MAX), remaining: z.int().min(0).optional(), reported_at: at });

const MACHINE = `mch_${uuid(0xe201)}` as const;
const container = (n: number, over: Partial<DevContainerItem>): DevContainerItem => ({
  docker_container_id: String(n).repeat(64),
  name: `web-app-dev-${n}`,
  source: { kind: "compose", name: "web-app" },
  state: "not_installed",
  requested: null,
  ...over,
});

const ITEMS: DevContainerItem[] = [
  container(1, { name: "web-app-devcontainer", source: { kind: "devcontainer", name: "web-app" }, state: "shown", container_id: "web-app-devcontainer-a1b2c3" }),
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
  // 会話の表示を始める・やめる（#793）。反映先を持たない。進み具合は dev_containers.list の requested と state で読む。
  // 一覧に無いコンテナは 404
  human("dev_containers.update", ["F40"], "dev_containers.list", {}, {
    fields: SHOW_FIELDS,
    item: itemWith(SHOW_FIELDS, { machine_id: idOf("mch"), docker_container_id: devContainer.shape.docker_container_id }),
    sameTarget: ["machine_id", "docker_container_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), docker_container_id: devContainer.shape.docker_container_id, show: z.boolean() })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINE, docker_container_id: "2".repeat(64), show: true } }], edge: [{ ok: true, item: { machine_id: MACHINE, docker_container_id: "1".repeat(64), show: false } }] },
  }),
] as const;
