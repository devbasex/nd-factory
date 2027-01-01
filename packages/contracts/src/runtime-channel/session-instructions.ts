import { z } from "zod";
import { idOf } from "../ids.ts";
import { sessionReport } from "../operations/machine-endpoint.ts";
import { handoffName, sessionProblemCode, sessionStep } from "../rows/local.ts";
import { localEnvName } from "../rows/local/local-envs.ts";
import { commitSha, githubRepo } from "../values.ts";

// 通り道の形のうち、指示の手順が `docker` のほかに本体へ頼むもの（docs/nd-factory/detail/session-container-operations.md の「指示の手順が本体に頼むもの」。#3286）。
// サービスとの受け渡し・状態ディレクトリ・証明・フィーチャートグルは本体が持ち、コンテナの部分は名前と引数の決まった頼みだけを出す。
// シークレットと証明の値は、引数にも結果にも載せない

const session = { session_id: idOf("ses") };
const received = { ...session, generation: z.int().min(1) };
const step = z.int().min(0).max(1_000);

// 記録に残す文。本体が、渡した値を伏せてから残す
const text = z.string().max(65_536);
const trouble = { step: sessionStep, problem: sessionProblemCode, text, relaunched: z.boolean() };
// 本体のログに残すこと。行の名前とレベルは本体が決める
const logEntry = z.discriminatedUnion("kind", [
  // 続けられる失敗。reason は失敗の種類の名前で、文は書けない
  z.strictObject({ kind: z.literal("problem"), reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), session_id: idOf("ses").optional(), exit_code: z.int().optional() }),
  z.strictObject({ kind: z.literal("start_trouble"), ...session, ...trouble }),
  z.strictObject({ kind: z.literal("instruction_failed"), ...session, instruction: z.enum(["stop", "delete", "run"]), ...trouble }),
  z.strictObject({ kind: z.literal("stop_progress"), ...session, phase: z.enum(["received", "stopped"]) }),
  z.strictObject({ kind: z.literal("project_dockerfile"), repository: githubRepo, commit: commitSha, digest: z.string().regex(/^[0-9a-f]{12,64}$/) }),
  z.strictObject({ kind: z.literal("out_of_memory"), ...session, killed: z.int().min(1), total: z.int().min(1) }),
  z.strictObject({ kind: z.literal("tmp_not_cleared"), ...session, left: z.int().min(1), kilobytes: z.int().min(0) }),
]);
export type SessionLogEntry = z.infer<typeof logEntry>;

// 組み立てる Dockerfile の前にある段の数と、全体の段の数
export const buildSteps = z.strictObject({ offset: step, total: step });

// 結果を書いていない頼みの結果は null
export const INSTRUCTION_OPERATIONS = [
  // 始めてよいかと、始める手順を分けるフィーチャートグル。結果は sessionStartCheck
  z.strictObject({ name: z.literal("session_start_check") }),

  // 段階と結果の知らせ。本体がサービスへ送る
  z.strictObject({ name: z.literal("session_report"), report: sessionReport }),
  // 止めたか消した。連れて止めた検証環境の名前を、止まった知らせに添える。結果は sessionStopped
  z.strictObject({ name: z.literal("session_stopped"), ...session, restart: z.boolean() }),
  z.strictObject({ name: z.literal("session_log"), entry: logEntry }),
  // イメージの組み立ての進み具合。始めるときの段の数と、終わった（null）こと。途中の進みは、steps を付けた session_image_build の出力から本体が読む
  z.strictObject({ name: z.literal("session_image_progress"), progress: z.strictObject({ step, total: step }).nullable() }),

  // 証明の入れ替えを止め、置いた分を消す（クラウドは止めるだけ）・始める途中のセッションの、最初のコネクタの証明を受け取って置く。
  // クラウドとミッションの証明を置くのは、session_cloud_tokens_place と session_mission_token_prepare
  z.strictObject({ name: z.literal("session_proof_hold"), ...session, proof: z.enum(["cloud", "mission", "connector"]) }),
  z.strictObject({ name: z.literal("session_connector_proof_place"), ...session }),

  // 再開用のコピー。移す先として最初の分を受け取り始める・作業場所へ戻す（結果は sessionCarryRestored）・起こしてよいかをサービスに尋ねる（結果は真偽）
  z.strictObject({ name: z.literal("session_carry_receive"), ...received }),
  z.strictObject({ name: z.literal("session_carry_restore"), ...received }),
  z.strictObject({ name: z.literal("session_carry_claim"), ...received, carry: z.boolean() }),
  // 作っている途中（outgoing）か受け取っている途中（incoming）のコピーをやめ、作業場所を空ける
  z.strictObject({ name: z.literal("session_carry_release"), ...session, copy: z.enum(["outgoing", "incoming"]) }),
  // 受け取ったもの（incoming）か、別の PC へ引き継がなかったものの一覧（left）を捨てる
  z.strictObject({ name: z.literal("session_carry_forget"), ...session, record: z.enum(["incoming", "left"]) }),

  // 選ばれた引継ぎ文書を受け取る。結果は sessionHandoffReceived。置くのは session_step_run の handoff
  z.strictObject({ name: z.literal("session_handoff_receive"), ...received }),
  // PC の設定を、コンテナの NDF へ渡す。結果は sessionSettingsDelivered で、設定の中身は載せない
  z.strictObject({ name: z.literal("session_settings_deliver"), ...session }),
  // サイドカーを起こす前に、同じボリュームを使う片付けの一時のサイドカーを止める
  z.strictObject({ name: z.literal("session_sidecar_clear"), ...session }),
] as const;

// machine_stopped は利用者が PC を休ませている、containers_allowed は通常のコンテナを動かしてよい、starts_stopped はストレージが停止の段階にある
export const sessionStartCheck = z.strictObject({
  machine_stopped: z.boolean(),
  containers_allowed: z.boolean(),
  starts_stopped: z.boolean(),
  features: z.strictObject({ mission_scenarios: z.boolean(), plugins: z.boolean(), mission_token: z.boolean(), connectors: z.boolean(), session_settings: z.boolean() }),
});
export type SessionStartCheck = z.infer<typeof sessionStartCheck>;
export const sessionStopped = z.strictObject({ local_env: localEnvName.nullable() });
export type SessionStopped = z.infer<typeof sessionStopped>;
// problem は、受け取れないか戻せない（failed）か、中身が壊れている（invalid）。戻せたら null
export const sessionCarryRestored = z.strictObject({ problem: z.enum(["failed", "invalid"]).nullable() });
export type SessionCarryRestored = z.infer<typeof sessionCarryRestored>;
export const sessionHandoffReceived = z.strictObject({ repository: githubRepo, name: handoffName, body: z.string() }).nullable();
export type SessionHandoffReceived = z.infer<typeof sessionHandoffReceived>;
export const sessionSettingsDelivered = z.strictObject({ delivered: z.boolean(), exit_code: z.int().optional() });
export type SessionSettingsDelivered = z.infer<typeof sessionSettingsDelivered>;
