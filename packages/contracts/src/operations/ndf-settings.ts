import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { containerId, NDF_CHANGES_SHOWN_MAX, NDF_PC_PLACE, NDF_SETTING_TEXT_MAX, NDF_SETTING_VALUE_MAX, NDF_SETTINGS_MAX, ndfChangeState, ndfDefinitions, type NdfSettingDefinition, ndfSettingKey, ndfSettingReading, type NdfSettingValue, ndfWritableScope, ndfWrittenSetting, ndfWrittenValue } from "../rows/local.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { list, one, uuid } from "./samples.ts";

// F39: ndf設定（#752。detail/ndf-settings.md）。持ち主が、自分の所有PC の見る場所 1 つで、NDF の今効いている値と決めたスコープを読み、
// ユーザー・所有PC・コンテナのスコープの値を追加・編集・削除する。
// 値・スコープ・重ね方は NDF の答えのままで、ここでは計算しない
const { read, human } = ownedBy("#752");

// definitions は、その場所の NDF の定義。まだ届いていなければ null。received_at は、サーバーが最後に受けた時刻
const ndfSettings = ndfSettingReading.omit({ definitions_digest: true }).extend({ machine_id: idOf("mch"), definitions: ndfDefinitions.nullable(), received_at: at });

const MACHINE = `mch_${uuid(0xe201)}` as const;
const SESSION = `ses_${uuid(0xe401)}` as const;
const definition = (key: string, over: Partial<NdfSettingDefinition>): NdfSettingDefinition => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc", "container", "repo"], pending: false, ...over });
const DEFINITIONS: NdfSettingDefinition[] = [
  definition("queue.concurrency", { description: "同時に進める Issue の数", description_en: "Number of issues to run at the same time", unit: "件", settable: true, managed: "concurrency", rule: { type: "integer", minimum: 1 } }),
  definition("relay.context_limit", { settable: true, rule: { type: "integer", minimum: 1 }, description: "会話を切り替える文脈の大きさ", description_en: "Context size at which the conversation is switched", unit: "token" }),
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
    after_removal: [
      { removed: "user", scope: "repo", value: "400000", path: ".ndf/project.json" },
      { removed: "pc", scope: "repo", value: "400000", path: ".ndf/project.json" },
    ],
  },
  { key: "run.checks", scope: "repo", value: null, omitted: "command", path: ".ndf/project.json", merged: [], unused: [] },
];
const reading = { machine_id: MACHINE, ndf_version: "12.3.19", definitions: DEFINITIONS, problem: null, unknown: [], read_at: "2026-01-02T23:59:00.000Z", received_at: "2026-01-02T23:59:01.000Z" };

// 変更 1 つ。expired は、30 日つながらずに期限が切れたこと。delivered はユーザーの変更だけが持ち、反映した PC の数・すべての PC の数・
// 見ている PC が反映した時刻（まだなら null）
const change = z.strictObject({
  change_id: idOf("nsc"),
  scope: ndfWritableScope,
  // コンテナの変更の、見る場所。ほかのスコープでは null
  place: containerId.nullable(),
  key: ndfSettingKey,
  value: ndfWrittenValue.nullable(),
  state: z.enum([...ndfChangeState.options, "expired"]),
  current: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable(),
  text: z.string().max(NDF_SETTING_TEXT_MAX),
  delivered: z.strictObject({ done: z.int().min(0), total: z.int().min(0), here_at: at.nullable() }).nullable(),
  created_at: at,
  updated_at: at,
});
const changes = z.strictObject({
  machine_id: idOf("mch"),
  // この PC の nd ランタイムが、コンテナの変更を受け取れる版か
  container_writable: z.boolean(),
  // ユーザーの設定の正本。変更は、この値を見ていたものとして送る
  user_values: z.array(ndfWrittenSetting).max(NDF_SETTINGS_MAX),
  // ユーザーの設定を受け取れなかった PC と、その理由
  user_problems: z.array(z.strictObject({ machine_id: idOf("mch"), name: z.string(), text: z.string().max(NDF_SETTING_TEXT_MAX) })),
  // 新しい順
  changes: z.array(change).max(NDF_CHANGES_SHOWN_MAX),
});
const CHANGE = (n: number) => `nsc_${uuid(0xe600 + n)}` as const;
const changeOf = (n: number, over: Partial<z.infer<typeof change>>): z.infer<typeof change> => ({
  change_id: CHANGE(n),
  scope: "pc",
  place: null,
  key: "relay.context_limit",
  value: "250000",
  state: "applied",
  current: null,
  text: "",
  delivered: null,
  created_at: "2026-01-02T23:58:00.000Z",
  updated_at: "2026-01-02T23:58:30.000Z",
  ...over,
});
// value が null なら、そのスコープの値を消す
const VALUE_FIELDS = z.strictObject({ value: ndfWrittenValue.nullable() });

export const NDF_SETTING_OPERATIONS = [
  // 自分の 1 台の所有PC の、見る場所 1 つの値。まだ届いていなければ空の一覧
  read("ndf_settings.list", ["F39"], {
    item: z.strictObject({ machine_id: idOf("mch"), place: containerId }),
    result: okList(ndfSettings),
    rowId: "place",
    examples: { normal: [list([{ ...reading, place: SESSION, values: VALUES }])], edge: [list([]), list([{ ...reading, place: NDF_PC_PLACE, ndf_version: "12.2.9", definitions: null, problem: { code: "unsupported", text: "" }, values: [] }])] },
  }),
  // ユーザーの設定の正本と、最近 30 日の変更と結果
  read("ndf_setting_changes.get", ["F39"], {
    item: z.strictObject({ machine_id: idOf("mch") }),
    result: okItem(changes),
    examples: {
      normal: [one({ machine_id: MACHINE, container_writable: true, user_values: [{ key: "relay.context_limit", value: "300000" }], user_problems: [], changes: [changeOf(2, { scope: "user", value: "300000", delivered: { done: 1, total: 2, here_at: "2026-01-02T23:58:30.000Z" } }), changeOf(5, { scope: "container", place: SESSION, value: "200000", state: "pending" }), changeOf(1, {})] })],
      edge: [
        one({ machine_id: MACHINE, container_writable: false, user_values: [], user_problems: [], changes: [] }),
        one({ machine_id: MACHINE, container_writable: true, user_values: [], user_problems: [{ machine_id: MACHINE, name: "acme-pc", text: "relay.context_limit" }], changes: [changeOf(4, { state: "conflict", current: "200000" }), changeOf(3, { value: null, state: "pending" })] }),
      ],
    },
  }),
  // 1 つのキーを、1 つのスコープで追加・変更・削除する。ユーザーはすぐ保存し、所有PC とコンテナは PC が受け取ってから反映する。
  // コンテナでは、変えるコンテナの見る場所を place で渡す（ほかのスコープでは使わない）。1 つの要求では、同じキーを 1 つのコンテナでだけ変えられる。
  // expected は、画面で見ていたそのスコープの値（無ければ null）。今の値と違えば変えない
  human("ndf_setting_changes.create", ["F39"], "ndf_setting_changes.get", { ...IDEMPOTENT, auditKeys: ["machine_id", "place", "change_id"] }, {
    fields: VALUE_FIELDS,
    item: itemWith(VALUE_FIELDS, { machine_id: idOf("mch"), place: containerId.optional(), scope: ndfWritableScope, key: ndfSettingKey, expected: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable(), idempotency_key: uuidValue }),
    sameTarget: ["machine_id", "scope", "key"],
    result: okItem(z.strictObject({ change_id: idOf("nsc"), state: ndfChangeState })),
    reasons: [
      { code: "ndf_setting_not_allowed", when: "always", status: 409 },
      { code: "ndf_setting_invalid", when: "always", status: 409 },
      { code: "ndf_setting_changed", when: "always", status: 409 },
      { code: "ndf_setting_not_read", when: "always", status: 409 },
      { code: "runtime_outdated", when: "always", status: 409 },
    ],
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => one({ change_id: CHANGE(0x10 + k), state: "pending" })), edge: [one({ change_id: CHANGE(0x20), state: "applied" })] },
  }),
  // PC に渡す前の変更を取り下げる
  human("ndf_setting_changes.withdraw", ["F39"], "ndf_setting_changes.get", { auditKeys: ["machine_id", "change_id"] }, {
    item: z.strictObject({ machine_id: idOf("mch"), change_id: idOf("nsc") }),
    sameTarget: ["machine_id", "change_id"],
    result: okItem(z.strictObject({ change_id: idOf("nsc"), state: ndfChangeState })),
    reasons: [{ code: "ndf_setting_change_started", when: "always", status: 409 }],
    examples: { normal: [one({ change_id: CHANGE(0x10), state: "withdrawn" })], edge: [] },
  }),
] as const;
