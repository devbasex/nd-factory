import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { localEnvGateKey, localEnvOpenedNumber, localEnvRequestKind, type LocalEnvRequestKind, localEnvStatus } from "../rows/local/local-envs.ts";
import { at } from "./fields.ts";
import { TEAM_NOT_ENABLED } from "./machines.ts";
import { missionClosed, ownedBy } from "./marks.ts";
import { list, MACHINE, one, PROJECT_A, PROJECT_B } from "./samples.ts";

// F49: ローカル検証環境（docs/nd-factory/local-environment.md）。フィーチャートグル local_environment が Off の間は 404 feature_disabled で断る。
// 見えるのも操作できるのも、所有PC の持ち主本人だけ。操作は頼みを行に残すだけで、コンテナはその PC の nd ランタイムが動かす
const { read, human } = ownedBy("#2792");

const TARGET = { machine_id: idOf("mch"), project_id: idOf("prj") };
const AUDIT = { auditKeys: ["machine_id", "project_id"] } as const;

// requested は、頼んだまま nd ランタイムがまだ済ませていないこと。reported_at は nd ランタイムから最後に受けた時刻。
// opened_number は、受付に最後に届いた番号。フロントは、開く URL に付けた番号と同じなら、開けたと分かる。本人のログインにだけ返し、まだ届いていなければ省く
const localEnv = z.strictObject({ ...TARGET, ...localEnvStatus.shape, opened_number: localEnvOpenedNumber.optional(), requested: localEnvRequestKind.nullable(), reported_at: at });
type LocalEnv = z.infer<typeof localEnv>;

const RUNNING: LocalEnv = {
  machine_id: MACHINE,
  project_id: PROJECT_A,
  name: "shop",
  state: "running",
  reason: null,
  memory_mb: { total: 540, db: 60 },
  storage_mb: { data: 1229, rebuildable: 4505 },
  urls: { local: "http://shop.localhost:18081", tailnet: null },
  code_at: "2026-01-02T23:10:00.000Z",
  last_used_at: "2026-01-02T23:50:00.000Z",
  requested: null,
  reported_at: "2026-01-02T23:59:00.000Z",
};
const STOPPED: LocalEnv = { ...RUNNING, project_id: PROJECT_B, name: "batch", state: "stopped", reason: "last_session", urls: { local: "http://batch.localhost:18082", tailnet: null } };
const PREPARING: LocalEnv = { ...RUNNING, state: "preparing", memory_mb: null, storage_mb: null, urls: { local: null, tailnet: null }, code_at: null };

// 頼みを受け取れない版の PC
const RUNTIME_OUTDATED = { code: "runtime_outdated", status: 409, when: "always", ground: "wait" } as const;
const MACHINE_OFFLINE = { code: "machine_offline", status: 409, when: "always", ground: "wait" } as const;
// 休ませている PC。動かす頼みだけを断る（docs/nd-factory/pc-stop.md の「自動では動き出さない」）
const MACHINE_STOPPED = { code: "machine_stopped", status: 409, when: "always", ground: "wait" } as const;
const NOT_RUNNING = { code: "local_env_not_running", status: 409, when: "always", ground: "wait" } as const;
const REMOVING = { code: "local_env_removing", status: 409, when: "always", ground: "corruption" } as const;

const target = z.strictObject(TARGET);
const requestResult = okItem(z.strictObject({ ...TARGET, requested: localEnvRequestKind.nullable() }));
const requested = (kind: LocalEnvRequestKind | null) => one({ machine_id: MACHINE, project_id: PROJECT_A, requested: kind });

export const LOCAL_ENV_OPERATIONS = [
  // 自分の所有PC の検証環境。合言葉は載せない。委任には、範囲に選んだプロジェクトの分だけを返す
  read("local_envs.list", ["F49"], {
    item: z.strictObject({ machine_id: idOf("mch").optional(), project_id: idOf("prj").optional() }),
    result: okList(localEnv),
    rowId: "project_id",
    reasons: [FEATURE_DISABLED],
    examples: { normal: [list([RUNNING, STOPPED])], edge: [list([]), list([PREPARING]), list([{ ...RUNNING, opened_number: "2718281828459045" }]), list([{ ...RUNNING, tailnet_unavailable: "not_logged_in" }]), list([{ ...STOPPED, state: "failed", reason: null, storage_shortage_mb: 3200, refused: { code: "storage_short", capacity: { now: 953.2, limit: 950, unit: "GB", reduce: "remove" } }, requested: "start" }]), list([{ ...PREPARING, waiting: { code: "too_many", resumes: true } }])] },
  }),
  // 開く先と合言葉。持ち主本人のログインだけが受け取れ、委任とミッションの証明には返さない。
  // 冪等キーを持たない（合言葉を応答の控えに残さない）。止まっている検証環境は起こさない
  human("local_envs.open", ["F49"], "local_envs.list", { ...AUDIT, ...missionClosed("/me/machines?machine={machine_id}") }, {
    item: target,
    sameTarget: ["machine_id", "project_id"],
    result: okItem(z.strictObject({ ...TARGET, urls: localEnvStatus.shape.urls, gate_key: localEnvGateKey })),
    reasons: [FEATURE_DISABLED, MACHINE_OFFLINE, TEAM_NOT_ENABLED, NOT_RUNNING],
    examples: { normal: [one({ machine_id: MACHINE, project_id: PROJECT_A, urls: RUNNING.urls, gate_key: "EXAMPLE-".repeat(5) })], edge: [] },
  }),
  // 前に写したコードで動かす。もう動いているか準備中なら、何も頼まずに成功を返す（requested は null）
  human("local_envs.start", ["F49"], "local_envs.list", AUDIT, {
    item: target,
    sameTarget: ["machine_id", "project_id"],
    result: requestResult,
    reasons: [FEATURE_DISABLED, MACHINE_OFFLINE, RUNTIME_OUTDATED, MACHINE_STOPPED, TEAM_NOT_ENABLED, REMOVING],
    examples: { normal: [requested("start")], edge: [requested(null)] },
  }),
  // 止める。データは残る。もう止まっていれば、何も頼まずに成功を返す
  human("local_envs.stop", ["F49"], "local_envs.list", AUDIT, {
    item: target,
    sameTarget: ["machine_id", "project_id"],
    result: requestResult,
    reasons: [FEATURE_DISABLED, MACHINE_OFFLINE, RUNTIME_OUTDATED, REMOVING],
    examples: { normal: [requested("stop")], edge: [requested(null)] },
  }),
  // ほかの端末から開けるよう、Tailscale の serve を始める。PC の名前が公開の台帳に載ると取り消せないので、ミッションの証明には閉じ、本人が始める。
  // 運用のトグル local_environment.serve が Off の間も feature_disabled で断る。もう張ってあれば、何も頼まずに成功を返す
  human("local_envs.serve", ["F49"], "local_envs.list", { ...AUDIT, ...missionClosed("/me/machines?machine={machine_id}") }, {
    item: target,
    sameTarget: ["machine_id", "project_id"],
    result: requestResult,
    reasons: [FEATURE_DISABLED, MACHINE_OFFLINE, RUNTIME_OUTDATED, TEAM_NOT_ENABLED, REMOVING, NOT_RUNNING],
    examples: { normal: [requested("serve")], edge: [requested(null)] },
  }),
  // データも消す。戻せないので、ミッションの証明には閉じ、本人が確定する
  human("local_envs.remove", ["F49"], "local_envs.list", { ...AUDIT, ...missionClosed("/me/machines?machine={machine_id}") }, {
    item: target,
    sameTarget: ["machine_id", "project_id"],
    result: requestResult,
    reasons: [FEATURE_DISABLED, MACHINE_OFFLINE, RUNTIME_OUTDATED],
    examples: { normal: [requested("remove")], edge: [] },
  }),
] as const;
