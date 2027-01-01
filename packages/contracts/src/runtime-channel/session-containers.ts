import { z } from "zod";
import { idOf } from "../ids.ts";
import { cliFailure, consultationMaterial, handoverInstruction, sessionCli, sessionPlugin, sharedDocumentPlace } from "../operations/machine-endpoint.ts";
import { PLUGIN_PACK_BYTES_MAX, PLUGINS_MAX } from "../plugins.ts";
import { branchName, handoffName, projectImageProblem, SESSION_DOCKERFILE_MAX_BYTES } from "../rows/local.ts";
import { consultation } from "../rows/local/consultations.ts";
import { githubRepo } from "../values.ts";
import { commandOutcome } from "./command.ts";
import { INSTRUCTION_OPERATIONS } from "./session-instructions.ts";

// 通り道の形のうち、セッションのコンテナの範囲（docs/nd-factory/detail/session-container-operations.md の「セッションのコンテナの決めた操作」。#2918）。
// イメージ・マウント・権限・ラベル・置き場のパスは引数に無く、本体のひな形が決める。シークレットと証明の値は、引数にも結果にも載せない

export const JOBS = {} as const;

const session = { session_id: idOf("ses") };
const received = { ...session, generation: z.int().min(1) };
const part = z.enum(["session", "sidecar"]);
export type SessionPart = z.infer<typeof part>;
const volume = z.enum(["work", "images", "exchange"]);
export type SessionVolume = z.infer<typeof volume>;
// 組み立てを待つ長さ。上限は 30 分
const buildTimeout = { timeout_ms: z.int().min(1).max(1_800_000) };
const placedText = z.string().max(8_388_608);

const imageDigest = z.string().regex(/^[0-9a-f]{12}$/);
const dockerfile = z.string().max(SESSION_DOCKERFILE_MAX_BYTES);
// プロジェクトのイメージ。project_image_find が答えた、イメージの名前と Dockerfile の要約値。イメージの名前（nd-project）は本体が付ける
const projectImage = z.strictObject({ image: imageDigest, dockerfile: imageDigest });
export type ProjectImageRef = z.infer<typeof projectImage>;

const material = consultationMaterial.shape.repositories.element.shape;
// 一時のコンテナの仕事。マウント・利用者・ネットワークは、本体が仕事ごとに決める
const oneOffTask = z.discriminatedUnion("kind", [
  // 認証と会話の受け渡しのボリュームの中の置き場を用意する
  z.strictObject({ kind: z.literal("session_init"), ...session }),
  // マシンの GitHub のアカウントで書き込めるか
  z.strictObject({ kind: z.literal("repository_access"), repository: githubRepo }),
  // 主リポジトリの .ndf/session.Dockerfile を読む
  z.strictObject({ kind: z.literal("project_dockerfile"), repository: githubRepo }),
  // 作業場所を始めの中身にする・サイドカーの利用者にも書けるようにする
  z.strictObject({ kind: z.literal("fresh_work"), ...session }),
  z.strictObject({ kind: z.literal("share_work"), ...session, narrow_ids: z.boolean() }),
  // コンテナの利用者の番号の範囲
  z.strictObject({ kind: z.literal("id_range") }),
  // 保存していない作業を数える
  z.strictObject({ kind: z.literal("unsaved_work"), ...session }),
  // 相談の材料を読んで受け渡しのボリュームへ置く・そこから作業場所へ移す
  z.strictObject({ kind: z.literal("consult_material"), ...session, project_id: idOf("prj"), repository: githubRepo, primary: z.boolean(), branch: branchName.nullable(), since: z.iso.date(), doc_paths: material.doc_paths }),
  z.strictObject({ kind: z.literal("consult_materials"), ...session, project_ids: z.array(idOf("prj")).max(100) }),
  // 相談の書く前の差分。リポジトリとブランチは、本体がコンテナのラベルから読む。相談でないか、共通のイメージがまだ無ければ打たない
  z.strictObject({ kind: z.literal("consult_diff"), ...session }),
  // 人が読んだ文を、既存のプロジェクトの Issue にする
  z.strictObject({ kind: z.literal("consult_issue"), handover: handoverInstruction }),
  // 会話の受け渡しの場所から、セッションの分を消す
  z.strictObject({ kind: z.literal("forget_relay"), ...session }),
  // プロジェクトのイメージで、会話の道具が起動するか
  z.strictObject({ kind: z.literal("project_image_check"), image: imageDigest }),
]);
export type OneOffTask = z.infer<typeof oneOffTask>;

// 中身を頼む側が渡すファイル。空の文字列なら消す
const placedFile = z.enum(["numbers", "project", "members", "language", "project_image", "docker_problem", "features"]);
export type PlacedFile = z.infer<typeof placedFile>;
// 中身を本体が持つもの。no_ は、前に置いたものを消す
const bundledFile = z.enum(["script", "clis_script", "tmux_conf", "runtime", "onboarding", "approval_mode", "mission_scenarios", "no_mission_scenarios", "session_skills", "no_session_skills", "no_managed_settings"]);
export type BundledFile = z.infer<typeof bundledFile>;

// 動いているセッションのコンテナの中で、会話の利用者として打つ手順。コマンドと待つ長さは、本体が手順ごとに決める
const missionBranch = { mission_branch: branchName.nullable() };
const containerStep = z.discriminatedUnion("kind", [
  // リポジトリを取得する。branch は取得するブランチ（null なら既定のブランチ）、mission_branch は初めて取得したときに起こす、ミッションのセッションのブランチ
  z.strictObject({ kind: z.literal("clone"), repository: githubRepo, branch: branchName.nullable(), ...missionBranch }),
  // 会話を起こす。theme は相談のテーマ、context_extension は延長に答えられる印
  z.strictObject({ kind: z.literal("start"), repository: githubRepo, theme: consultation.pick({ theme_id: true, folder: true }).nullable(), ...missionBranch, context_extension: z.boolean() }),
  // 止まった実行の続きを流す
  z.strictObject({ kind: z.literal("run"), repository: githubRepo, issue: z.int().min(1) }),
  // コンテナを止める前の支度をする・その支度を打ち切る
  z.strictObject({ kind: z.literal("stop"), repository: githubRepo, force: z.boolean() }),
  z.strictObject({ kind: z.literal("interrupt") }),
  z.strictObject({ kind: z.literal("update_ndf") }),
  // 相談の材料の案内（JSON）を書く
  z.strictObject({ kind: z.literal("consult_notes"), text: placedText }),
  // 引継ぎ文書を置く
  z.strictObject({ kind: z.literal("handoff"), repository: githubRepo, file: handoffName, text: placedText }),
  // プラグインを取得する。標準出力は、Git の pack を base64 にしたもの
  z.strictObject({ kind: z.literal("plugin_fetch"), plugin: sessionPlugin }),
  // /tmp を空にする。標準出力は、消せずに残った数と量（KB）
  z.strictObject({ kind: z.literal("clear_tmp") }),
  // 後から渡した値を、次のシェルから読めるか
  z.strictObject({ kind: z.literal("live_secrets") }),
  // サイドカーの Docker が応えるか
  z.strictObject({ kind: z.literal("docker_answers") }),
]);
export type ContainerStep = z.infer<typeof containerStep>;

const foundImage = z.enum(["base", "session", "sidecar", "collector"]);
export type FoundImage = z.infer<typeof foundImage>;

// 結果を書いていない操作の結果は sessionOutcome
export const OPERATIONS = [
  // 読むだけの操作。Docker を使えるか（結果は dockerReadiness）・セッションの部品（sessionPartFound）・ボリュームがあるか（真偽）・手元のイメージ（imageFound）。
  // 部品とボリュームは、同じ名前でもこのセッションのものでなければ name_taken の失敗にする
  z.strictObject({ name: z.literal("docker_ready") }),
  z.strictObject({ name: z.literal("session_part_find"), ...session, part }),
  z.strictObject({ name: z.literal("session_volume_find"), ...session, volume }),
  z.strictObject({ name: z.literal("image_find"), image: foundImage }),
  // サイドカーの出力の末尾
  z.strictObject({ name: z.literal("sidecar_log_read"), ...session }),
  // セッションのコンテナを作る。作業場所のボリュームが無ければ作る。project_image が null なら共通のイメージ
  z.strictObject({
    name: z.literal("session_container_create"),
    ...session,
    repository: githubRepo,
    branch: branchName.nullable(),
    kind: z.enum(["development", "mission", "theme_talk"]),
    // シークレットの置き場を、開発でないセッションにも付けるか
    secrets: z.boolean(),
    project_image: projectImage.nullable(),
  }),
  // Docker のサイドカーを作る。中のイメージのボリュームが無ければ作る
  z.strictObject({ name: z.literal("sidecar_create"), ...session }),
  // 起こす前のサイドカーに、Docker の設定と、要るなら利用者の番号の狭い範囲を置く
  z.strictObject({ name: z.literal("sidecar_settings_place"), ...session, narrow_ids: z.boolean() }),
  // サイドカーのメモリの上限を、Docker が使えるメモリに合わせる。もう合っていれば変えない。読めなければ何もせず null
  z.strictObject({ name: z.literal("sidecar_memory_fit"), ...session }),
  z.strictObject({ name: z.literal("session_part_start"), ...session, part }),
  z.strictObject({ name: z.literal("session_part_stop"), ...session, part }),
  z.strictObject({ name: z.literal("session_part_remove"), ...session, part }),
  // 一時停止で部品を凍らせる・凍った所から続ける（docs/nd-factory/session-pause.md の「止める順と戻す順」）
  z.strictObject({ name: z.literal("session_part_pause"), ...session, part }),
  z.strictObject({ name: z.literal("session_part_unpause"), ...session, part }),
  // 相談の受け渡しのボリュームを作る・セッションのボリュームを消す（もう無ければ何もしない）
  z.strictObject({ name: z.literal("exchange_volume_create"), ...session }),
  z.strictObject({ name: z.literal("session_volume_remove"), ...session, volume }),
  z.strictObject({ name: z.literal("one_off_run"), task: oneOffTask }),

  // 反映のパイプラインが置いた共通のイメージを取る。結果は sessionImagePulled
  z.strictObject({ name: z.literal("session_image_pull") }),
  z.strictObject({ name: z.literal("sidecar_image_pull") }),
  // 共通のイメージの、土台か層を組み立てる
  z.strictObject({ name: z.literal("session_image_build"), layer: z.enum(["base", "session"]), ...buildTimeout }),
  // Dockerfile に当たるプロジェクトのイメージ。結果は projectImageFound
  z.strictObject({ name: z.literal("project_image_find"), dockerfile }),
  // プロジェクトのイメージを、Dockerfile から組み立てる・その上に仕上げの段を重ねる・消す（stage は仕上げの前のもの）
  z.strictObject({ name: z.literal("project_image_build"), image: imageDigest, dockerfile, ...buildTimeout }),
  z.strictObject({ name: z.literal("project_image_finish"), image: imageDigest, ...buildTimeout }),
  z.strictObject({ name: z.literal("project_image_remove"), image: imageDigest, stage: z.boolean() }),

  // イメージの組み立てが残したビルドキャッシュのうち、nd ランタイムの分だけを消す。結果は buildCacheDropped
  z.strictObject({ name: z.literal("build_cache_drop") }),

  // 会話ログの収集コンテナ。イメージを取る・今あるものを読む（結果は collectorFound）・作って起こす・起こす・消す（nd ランタイムのイメージのものだけ）
  z.strictObject({ name: z.literal("collector_image_pull") }),
  z.strictObject({ name: z.literal("collector_find") }),
  z.strictObject({ name: z.literal("collector_create") }),
  z.strictObject({ name: z.literal("collector_start") }),
  z.strictObject({ name: z.literal("collector_remove") }),

  // 動いているセッションのコンテナの中で、手順を 1 つ打つ。通り道から頼まれたときは、渡したシークレットの値を出力から伏せて返す
  z.strictObject({ name: z.literal("session_step_run"), ...session, step: containerStep }),
  // 会話の利用者の hook の写しを、本体の持つ配布物に入れ替える。まだ写しが無ければ変えない。結果は sessionHookReplaced
  z.strictObject({ name: z.literal("session_hook_replace"), ...session }),

  // 動いているセッションのコンテナの、決まった場所にファイルを置く
  z.strictObject({ name: z.literal("session_file_place"), ...session, file: placedFile, text: placedText }),
  z.strictObject({ name: z.literal("session_bundle_place"), ...session, bundle: bundledFile }),
  // プラグインの置き場を用意し、plugins に無いものを消す。all は消さずに用意するだけ、none は置き場ごと消す。結果の標準出力は pluginsKept の JSON
  z.strictObject({ name: z.literal("session_plugins_keep"), ...session, plugins: z.union([z.array(sessionPlugin).max(PLUGINS_MAX), z.enum(["all", "none"])]) }),
  // 取得したプラグイン 1 つ（Git の pack を base64 にしたもの）の中身を確かめ、置き場に加える
  z.strictObject({ name: z.literal("session_plugin_place"), ...session, plugin: sessionPlugin, pack: z.string().max(Math.ceil(PLUGIN_PACK_BYTES_MAX / 3) * 4) }),
  z.strictObject({ name: z.literal("session_documents_place"), ...session, place: sharedDocumentPlace.nullable() }),
  // 置いてある clis_script で CLI を今の版にする。空なら手順の既定のもの
  z.strictObject({ name: z.literal("session_clis_update"), ...session, clis: z.array(z.enum(["claude", "codex", ...sessionCli.options])).max(8) }),

  // シークレットと証明を、本体が受け取ってコンテナの置き場へ書く。結果は sessionValuesPlaced
  // selected が偽なら受け取らず、前に置いたものを空にする
  z.strictObject({ name: z.literal("session_secrets_place"), ...received, selected: z.boolean() }),
  // 後から足した組で置き換える。結果は sessionSecretsGiven
  z.strictObject({ name: z.literal("session_secrets_give"), ...received, revision: z.int().min(1) }),
  z.strictObject({ name: z.literal("session_cloud_tokens_place"), ...received }),
  z.strictObject({ name: z.literal("session_cloud_tokens_remove"), ...session }),
  // 動いている間の入れ替え。本体が受け取って持っている証明を書く（received）か、置いた証明を空にする（none）
  z.strictObject({ name: z.literal("session_cloud_tokens_renew"), ...session, tokens: z.enum(["received", "none"]) }),
  // ミッションの証明の呼び方だけを置く・置いた証明を消す
  z.strictObject({ name: z.literal("session_mission_token_prepare"), ...session }),
  z.strictObject({ name: z.literal("session_mission_token_remove"), ...session }),

  // 指示の手順が、`docker` のほかに本体へ頼むもの
  ...INSTRUCTION_OPERATIONS,
] as const;

// 失敗したコマンドの終了コード。コマンドの失敗でなければ無い
const exitCode = { exit_code: z.int().optional() };
// コマンドの結果。終わらなかったか打たなかったときは、種類（ETIMEDOUT・STORAGE_RESERVING・name_taken など）と人が読む理由
export const sessionOutcome = z.union([commandOutcome.options[0], z.strictObject({ error: z.string().max(64), text: z.string(), ...exitCode })]);
export type SessionOutcome = z.infer<typeof sessionOutcome>;
export const dockerReadiness = z.enum(["ready", "docker_unavailable", "docker_too_old"]);
export type DockerReadiness = z.infer<typeof dockerReadiness>;
// セッションの部品の今の姿。無ければ null。
// secrets・consult・github は、シークレットの置き場・相談のラベル・GitHub のログインを持つか。前の版が作ったコンテナは持たないことがある。
// mission は、ミッションのセッションのコンテナか（作るときに付けたブランチのラベルが、そのセッションのもの）。
// asks は、`ndf ask` の質問と承認をフロントで受ける印を持つか。前の版が作ったミッションのセッションのコンテナは持たない。
// running は、動いていて凍っていないか。paused は、一時停止（docker pause）で凍っているか。Docker の `State.Running` は凍っている間も真のまま
export const sessionPartFound = z
  .strictObject({
    running: z.boolean(),
    paused: z.boolean(),
    memory: z.number(),
    image: z.string(),
    secrets: z.boolean(),
    consult: z.boolean(),
    mission: z.boolean(),
    github: z.boolean(),
    asks: z.boolean(),
    dockerfile: z.string(),
    dockerConfig: z.string().nullable(),
  })
  .readonly();
export type SessionPartFound = z.infer<typeof sessionPartFound>;
// created_at は組み立てた時刻（ミリ秒）で、読めなければ null。イメージが無ければ全体が null
export const imageFound = z.strictObject({ id: z.string(), created_at: z.number().nullable() }).nullable();
export type ImageFound = z.infer<typeof imageFound>;
// own_image は、nd ランタイムが使うイメージから作ったものか。利用者が別のイメージで作った同じ名前のコンテナは偽。無ければ全体が null
export const collectorFound = z.strictObject({ running: z.boolean(), image_id: z.string(), own_image: z.boolean() }).nullable();
export type CollectorFound = z.infer<typeof collectorFound>;
// 消せたか、消すものが無ければ null
export const buildCacheDropped = z.strictObject(exitCode).nullable();
// sha256 は置いた配布物の要約値で、置けなければ null
export const sessionHookReplaced = z.strictObject({ sha256: z.string().nullable(), ...exitCode });
export type SessionHookReplaced = z.infer<typeof sessionHookReplaced>;
// placed は、選んだとおりのものが置いてある名前。removed は、置いてあったものを消したか
export const pluginsKept = z.object({ placed: z.array(z.string()), removed: z.boolean() });
// problem は、取れずに組み立てへ戻る理由。取れたら null。none は置き場を持たない設置
export const sessionImagePulled = z.strictObject({ problem: z.enum(["none", "session_image_not_published", "session_image_pull_failed", "session_image_digest_mismatch"]).nullable(), ...exitCode });
export type SessionImagePulled = z.infer<typeof sessionImagePulled>;
export const projectImageFound = projectImage.extend({ present: z.boolean() });
export type ProjectImageFound = z.infer<typeof projectImageFound>;
// problem は、受け取れなかったか、置けなかったか。text は手順の出力の末尾で、渡した値は伏せてある
export const sessionValuesPlaced = z.strictObject({ problem: z.enum(["not_received", "not_placed"]).nullable(), text: z.string(), ...exitCode });
export type SessionValuesPlaced = z.infer<typeof sessionValuesPlaced>;
// revision は置いた組の版、missing_clis は入れられなかったクラウドの CLI、cli_exit_code はそのうち最後に失敗した手順の終了コード、cli_failures は失敗した段の分かるもの
export const sessionSecretsGiven = sessionValuesPlaced.extend({ revision: z.int().min(0), missing_clis: z.array(sessionCli), cli_exit_code: z.int().optional(), cli_failures: z.array(cliFailure).optional() });
export type SessionSecretsGiven = z.infer<typeof sessionSecretsGiven>;
// project はプロジェクトのイメージの要約値と、コンテナのラベルに付ける Dockerfile の要約値。null なら共通のイメージで、problem はその理由
export const projectChoice = z.strictObject({ project: projectImage.nullable(), problem: projectImageProblem.optional() });
