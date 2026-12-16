import { z } from "zod";
import { idOf } from "../ids.ts";
import { okList } from "../operation.ts";
import { containerId, NDF_PC_PLACE, ndfDefinitions, type NdfSettingDefinition, ndfSettingReading, type NdfSettingValue } from "../rows/local.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { list, uuid } from "./samples.ts";

// F39: ndf設定（#752。detail/ndf-settings.md）。持ち主が、自分の所有PC の見る場所 1 つで、NDF の今効いている値と決めたスコープを読む。
// 値・スコープ・重ね方は NDF の答えのままで、ここでは計算しない
const { read } = ownedBy("#752");

// definitions は、その場所の NDF の定義。まだ届いていなければ null。received_at は、サーバーが最後に受けた時刻
const ndfSettings = ndfSettingReading.omit({ definitions_digest: true }).extend({ machine_id: idOf("mch"), definitions: ndfDefinitions.nullable(), received_at: at });

const MACHINE = `mch_${uuid(0xe201)}` as const;
const SESSION = `ses_${uuid(0xe401)}` as const;
const definition = (key: string, over: Partial<NdfSettingDefinition>): NdfSettingDefinition => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc", "container", "repo"], pending: false, ...over });
const DEFINITIONS: NdfSettingDefinition[] = [
  definition("queue.concurrency", { description: "同時に進める Issue の数", description_en: "Number of issues to run at the same time", unit: "件" }),
  definition("relay.context_limit", { description: "会話を切り替える文脈の大きさ", description_en: "Context size at which the conversation is switched", unit: "token" }),
  definition("run.checks", { description: "検査のコマンド", class: "command", scopes: ["repo"] }),
];
const fromDefault = { scope: "default", path: null } as const;
const VALUES: NdfSettingValue[] = [
  { key: "queue.concurrency", ...fromDefault, value: "5", merged: [], unused: [] },
  {
    key: "relay.context_limit",
    scope: "repo",
    value: "400000",
    path: ".ndf/project.json",
    merged: [],
    unused: [
      { ...fromDefault, value: "350000", reason: "overridden" },
      { scope: "user", value: "300000", path: "~/.config/ndf/settings/user.json", reason: "overridden" },
      { scope: "pc", value: "250000", path: "~/.config/ndf/settings/pc.json", reason: "overridden" },
    ],
  },
  { key: "run.checks", scope: "repo", value: null, omitted: "command", path: ".ndf/project.json", merged: [], unused: [] },
];
const reading = { machine_id: MACHINE, ndf_version: "12.3.19", definitions: DEFINITIONS, problem: null, unknown: [], read_at: "2026-01-02T23:59:00.000Z", received_at: "2026-01-02T23:59:01.000Z" };

export const NDF_SETTING_OPERATIONS = [
  // 自分の 1 台の所有PC の、見る場所 1 つの値。まだ届いていなければ空の一覧
  read("ndf_settings.list", ["F39"], {
    item: z.strictObject({ machine_id: idOf("mch"), place: containerId }),
    result: okList(ndfSettings),
    rowId: "place",
    examples: { normal: [list([{ ...reading, place: SESSION, values: VALUES }])], edge: [list([]), list([{ ...reading, place: NDF_PC_PLACE, ndf_version: "12.2.9", definitions: null, problem: { code: "unsupported", text: "" }, values: [] }])] },
  }),
] as const;
