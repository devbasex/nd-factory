import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { containerId, NDF_CHANGES_SHOWN_MAX, NDF_PC_PLACE, NDF_SETTING_TEXT_MAX, NDF_SETTING_VALUE_MAX, NDF_SETTINGS_MAX, ndfChangeState, ndfDefinitions, NDF_PULL_CHANGES_MAX, ndfPullOutcome, ndfPullState, ndfRepositoryChange, ndfDockerfileChange, type NdfSettingDefinition, ndfPcFileScope, ndfSettingKey, ndfSettingReading, type NdfSettingValue, ndfWrittenSetting, ndfWrittenValue } from "../rows/local.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { subPatrolReading, subPatrolTimes, subPatrolValue } from "../rows/local/sub-patrols.ts";
import { githubRepo } from "../values.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy, OWNER_ONLY_IDEMPOTENT } from "./marks.ts";
import { list, one, uuid } from "./samples.ts";

// F39: ndf設定（#752。detail/ndf-settings.md）。持ち主が、自分の所有PC の見る場所 1 つで、NDF の今効いている値と決めたスコープを読み、
// ユーザー・所有PC のスコープの値を追加・編集・削除し、リポジトリの値の変更を Pull Request にする。
// 値・スコープ・重ね方は NDF の答えのままで、ここでは計算しない
const { read, human } = ownedBy("#752");

// definitions は、その場所の NDF の定義。まだ届いていなければ null。received_at は、サーバーが最後に受けた時刻
const ndfSettings = ndfSettingReading.omit({ definitions_digest: true }).extend({ machine_id: idOf("mch"), definitions: ndfDefinitions.nullable(), received_at: at });

const MACHINE = `mch_${uuid(0xe201)}` as const;
const SESSION = `ses_${uuid(0xe401)}` as const;
const definition = (key: string, over: Partial<NdfSettingDefinition>): NdfSettingDefinition => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc", "repo"], pending: false, ...over });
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
      { ...fromDefault, value: "450000", reason: "overridden" },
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
  scope: ndfPcFileScope,
  key: ndfSettingKey,
  value: ndfWrittenValue.nullable(),
  state: z.enum([...ndfChangeState.options, "expired"]),
  current: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable(),
  text: z.string().max(NDF_SETTING_TEXT_MAX),
  delivered: z.strictObject({ done: z.int().min(0), total: z.int().min(0), here_at: at.nullable() }).nullable(),
  created_at: at,
  updated_at: at,
});
// リポジトリの変更 1 回分（まとめて 1 つの Pull Request）。number は Pull Request の番号、conflicts は、宛て先の値がフロントで見ていた値と違ったキーと今の値。
// dockerfile は、プロジェクトの Dockerfile を書いた（write）か消した（remove）か。変えていなければ無い。
// dockerfile_conflict は、宛て先の Dockerfile が見ていた中身と違ったときの今の中身で、リポジトリごとに最も新しい変更にだけ付ける
const pull = z.strictObject({
  change_id: idOf("nsc"),
  repository: z.string(),
  changes: z.array(ndfRepositoryChange.omit({ expected: true })).max(NDF_PULL_CHANGES_MAX),
  dockerfile: z.enum(["write", "remove"]).optional(),
  // プロジェクトに足したリポジトリの .ndf/ の用意
  prepare: z.literal(true).optional(),
  state: z.enum([...ndfPullState.options, "expired"]),
  ...ndfPullOutcome,
  created_at: at,
  updated_at: at,
});
const changes = z.strictObject({
  machine_id: idOf("mch"),
  // この PC の nd ランタイムが、リポジトリの変更を受け取れる版か
  repository_writable: z.boolean(),
  // ユーザーの設定の正本。変更は、この値を見ていたものとして送る
  user_values: z.array(ndfWrittenSetting).max(NDF_SETTINGS_MAX),
  // ユーザーの設定を受け取れなかった PC と、その理由
  user_problems: z.array(z.strictObject({ machine_id: idOf("mch"), name: z.string(), text: z.string().max(NDF_SETTING_TEXT_MAX) })),
  // 新しい順
  changes: z.array(change).max(NDF_CHANGES_SHOWN_MAX),
  pulls: z.array(pull).max(NDF_CHANGES_SHOWN_MAX),
});
const CHANGE = (n: number) => `nsc_${uuid(0xe600 + n)}` as const;
const changeOf = (n: number, over: Partial<z.infer<typeof change>>): z.infer<typeof change> => ({
  change_id: CHANGE(n),
  scope: "pc",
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
const pullOf = (n: number, over: Partial<z.infer<typeof pull>>): z.infer<typeof pull> => ({
  change_id: CHANGE(n),
  repository: "acme/web",
  changes: [{ key: "relay.context_limit", value: "350000" }],
  state: "open",
  number: 42,
  conflicts: [],
  problem: null,
  text: "",
  created_at: "2026-01-02T23:58:00.000Z",
  updated_at: "2026-01-02T23:58:30.000Z",
  ...over,
});
// changes（ndf設定の値）と dockerfile（主リポジトリのプロジェクトの Dockerfile。project-images.md の「編集のしかた」）の、少なくともどちらかを変える
const PULL_FIELDS = z.strictObject({ changes: z.array(ndfRepositoryChange).max(NDF_PULL_CHANGES_MAX), dockerfile: ndfDockerfileChange.optional() });
// value が null なら、そのスコープの値を消す
const VALUE_FIELDS = z.strictObject({ value: ndfWrittenValue.nullable() });
// サブリポジトリの巡回（docs/nd-factory/detail/ndf-settings.md の「サブリポジトリの巡回」）。
// 選べない理由は、どのサブリポジトリにも同じように当たる。session_not_running はメインのリポジトリの動いている自分のセッションが無い、
// sub_patrols_unsupported は NDF がこの設定を受けない、ndf_setting_not_read は NDF の答えがまだ届いていないか読めない、runtime_outdated は nd ランタイムがこの変更を扱えない
const subPatrolUnavailable = z.enum(["session_not_running", "sub_patrols_unsupported", "ndf_setting_not_read", "runtime_outdated"]);
// 最後の変更。pending・handed・open・merged は変更中（merged は、マージした値を NDF がまだ読んでいない間）、conflict・failed・expired は Pull Request にできなかった。
// 終わった変更と、今効いている値と同じになった変更は返さない。current は conflict のときの、宛て先の今の値
const subPatrolPull = z.strictObject({
  change_id: idOf("nsc"),
  value: subPatrolValue,
  state: z.enum(["pending", "handed", "open", "merged", "conflict", "failed", "expired"]),
  number: ndfPullOutcome.number,
  problem: ndfPullOutcome.problem,
  current: subPatrolReading.nullable(),
  updated_at: at,
});
const subPatrols = z.strictObject({
  project_id: idOf("prj"),
  unavailable: subPatrolUnavailable.nullable(),
  // メインでないリポジトリごと。value は NDF の答えた今効いている値で、届いていないか知らない形なら null。
  // times は次の巡回の時期で、計画が動いていないか、NDF が返していなければ null
  repositories: z.array(z.strictObject({ repository: githubRepo, value: subPatrolReading.nullable(), change: subPatrolPull.nullable(), times: subPatrolTimes.nullable() })),
});
const PROJECT = `prj_${uuid(0xe801)}` as const;
const SUB_PATROL_PULL: z.infer<typeof subPatrolPull> = { change_id: CHANGE(0x50), value: { mode: "same_as_main" }, state: "open", number: 42, problem: null, current: null, updated_at: "2026-01-02T23:58:30.000Z" };
// 変更を受け付けないとき。1 つのキーの変更と、まとめた Pull Request の両方で確かめる
const WRITE_REASONS = [
  { code: "ndf_setting_not_allowed", when: "always", status: 409, ground: "corruption" },
  { code: "ndf_setting_invalid", when: "always", status: 409, ground: "corruption" },
  { code: "ndf_setting_changed", when: "always", status: 409, ground: "corruption" },
  { code: "ndf_setting_not_read", when: "always", status: 409, ground: "wait" },
  { code: "runtime_outdated", when: "always", status: 409, ground: "wait" },
] as const;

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
      normal: [one({ machine_id: MACHINE, repository_writable: true, user_values: [{ key: "relay.context_limit", value: "300000" }], user_problems: [], changes: [changeOf(2, { scope: "user", value: "300000", delivered: { done: 1, total: 2, here_at: "2026-01-02T23:58:30.000Z" } }), changeOf(5, { value: "200000", state: "pending" }), changeOf(1, {})], pulls: [pullOf(6, {})] })],
      edge: [
        one({ machine_id: MACHINE, repository_writable: false, user_values: [], user_problems: [], changes: [], pulls: [] }),
        one({ machine_id: MACHINE, repository_writable: true, user_values: [], user_problems: [{ machine_id: MACHINE, name: "acme-pc", text: "relay.context_limit" }], changes: [changeOf(4, { state: "conflict", current: "200000" }), changeOf(3, { value: null, state: "pending" })], pulls: [pullOf(7, { state: "conflict", number: null, conflicts: [{ key: "relay.context_limit", current: "300000" }] }), pullOf(8, { state: "failed", number: null, problem: "push_refused", text: "remote rejected" }), pullOf(9, { changes: [], dockerfile: "write", state: "conflict", number: null, dockerfile_conflict: { current: "FROM ${ND_SESSION_IMAGE}\nUSER root\nRUN apt-get update && apt-get install -y graphviz\n" } }), pullOf(10, { changes: [], prepare: true })] }),
      ],
    },
  }),
  // 1 つのキーを、1 つのスコープで追加・変更・削除する。ユーザーはすぐ保存し、所有PC は PC が受け取ってから反映する。
  // 廃止したコンテナのスコープ（#1196）は、形で断る。
  // expected は、フロントで見ていたそのスコープの値（無ければ null）。今の値と違えば変えない
  human("ndf_setting_changes.create", ["F39"], "ndf_setting_changes.get", { ...IDEMPOTENT, auditKeys: ["machine_id", "change_id"] }, {
    fields: VALUE_FIELDS,
    item: itemWith(VALUE_FIELDS, { machine_id: idOf("mch"), scope: ndfPcFileScope, key: ndfSettingKey, expected: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable(), idempotency_key: uuidValue }),
    sameTarget: ["machine_id", "scope", "key"],
    result: okItem(z.strictObject({ change_id: idOf("nsc"), state: ndfChangeState })),
    reasons: WRITE_REASONS,
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => one({ change_id: CHANGE(0x10 + k), state: "pending" })), edge: [one({ change_id: CHANGE(0x20), state: "applied" })] },
  }),
  // PC に渡す前の変更（リポジトリの変更を含む）を取り下げる
  human("ndf_setting_changes.withdraw", ["F39"], "ndf_setting_changes.get", { auditKeys: ["machine_id", "change_id"] }, {
    item: z.strictObject({ machine_id: idOf("mch"), change_id: idOf("nsc") }),
    sameTarget: ["machine_id", "change_id"],
    result: okItem(z.strictObject({ change_id: idOf("nsc"), state: ndfChangeState })),
    reasons: [{ code: "ndf_setting_change_started", when: "always", status: 409, ground: "irreversible" }],
    examples: { normal: [one({ change_id: CHANGE(0x10), state: "withdrawn" })], edge: [] },
  }),
  // 見ているセッションのリポジトリの変更を、まとめて 1 つの Pull Request にする。PC が受け取ってから作る。効くのはマージの後。
  // Dockerfile を変えられるのは主リポジトリのセッションだけで、守りの検査（packages/core の session-dockerfile.ts）に外れれば ndf_setting_invalid
  human("ndf_setting_pulls.create", ["F39"], "ndf_setting_changes.get", { ...IDEMPOTENT, auditKeys: ["project_id", "machine_id", "place", "change_id"] }, {
    fields: PULL_FIELDS,
    item: itemWith(PULL_FIELDS, { project_id: idOf("prj"), machine_id: idOf("mch"), place: idOf("ses"), idempotency_key: uuidValue }),
    sameTarget: ["machine_id", "place"],
    result: okItem(z.strictObject({ change_id: idOf("nsc"), state: ndfPullState })),
    reasons: [
      ...WRITE_REASONS,
      { code: "team_not_enabled", when: "always", status: 409, ground: "identity" },
      { code: "repo_not_in_project", when: "always", status: 409, ground: "wait" },
      { code: "project_transfer_in_progress", when: "always", status: 409, ground: "wait" },
    ],
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => one({ change_id: CHANGE(0x30 + k), state: "pending" })), edge: [] },
  }),
  // プロジェクトのサブリポジトリごとの巡回。プロジェクトを見られる人が読める。今の値と時期は、読む人の自分のセッションに届いた NDF の答えで、変更中の値はチームで同じ
  read("sub_patrols.get", ["F39"], {
    item: z.strictObject({ project_id: idOf("prj") }),
    result: okItem(subPatrols),
    examples: {
      normal: [
        one({
          project_id: PROJECT,
          unavailable: null,
          repositories: [
            { repository: "acme/api", value: { mode: "none" }, change: SUB_PATROL_PULL, times: [] },
            { repository: "acme/docs", value: { mode: "chosen", kinds: [{ kind: "discover", frequency: [{ trigger: "interval_seconds", every: 86_400 }] }, { kind: "docs", frequency: [] }] }, change: null, times: [{ kind: "discover", triggers: [{ trigger: "interval_seconds", every: 86_400, at: "2026-01-03T09:00:00.000Z", left: null }] }, { kind: "docs", triggers: [{ trigger: "changed_lines", every: 500, at: null, left: 120 }] }] },
          ],
        }),
      ],
      edge: [
        one({ project_id: PROJECT, unavailable: null, repositories: [] }),
        one({ project_id: PROJECT, unavailable: "sub_patrols_unsupported", repositories: [{ repository: "acme/api", value: null, change: null, times: null }] }),
        one({ project_id: PROJECT, unavailable: "session_not_running", repositories: [{ repository: "acme/api", value: { mode: "unset" }, change: { ...SUB_PATROL_PULL, state: "conflict", number: null, current: { mode: "none" } }, times: null }] }),
      ],
    },
  }),
  // 1 つのサブリポジトリの巡回を変える Pull Request を、メインのリポジトリに作る。変えられるのはチームのオーナーだけで、効くのはマージの後。
  // expected は、見ていた値（変更中の値があれば、それ）。宛て先の値がこれと違えば書かない
  human("sub_patrols.update", ["F39"], "sub_patrols.get", { ...OWNER_ONLY_IDEMPOTENT, auditKeys: ["project_id", "change_id"] }, {
    item: z.strictObject({ project_id: idOf("prj"), repository: githubRepo, value: subPatrolValue, expected: subPatrolReading, idempotency_key: uuidValue }),
    sameTarget: ["project_id", "repository"],
    result: okItem(z.strictObject({ change_id: idOf("nsc"), state: ndfPullState })),
    reasons: [
      // 同じ種類か同じ契機を 2 回書いた
      { code: "ndf_setting_invalid", when: "always", status: 409, ground: "corruption" },
      ...subPatrolUnavailable.options.map((code) => ({ code, when: "always" as const, status: 409 as const, ground: "wait" as const })),
      { code: "team_not_enabled", when: "always", status: 409, ground: "identity" },
      { code: "repo_not_in_project", when: "always", status: 409, ground: "wait" },
      { code: "project_transfer_in_progress", when: "always", status: 409, ground: "wait" },
    ],
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => one({ change_id: CHANGE(0x60 + k), state: "pending" })), edge: [] },
  }),
] as const;
