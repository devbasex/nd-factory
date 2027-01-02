import type { ApprovalEvidence } from "@nd-factory/contracts/approval-evidence";
import { type CliFailure, cliFailure } from "@nd-factory/contracts/machine-endpoint";
import type { AuditPlacedPlugins } from "@nd-factory/contracts/rows/audit";
import type { CloudTokens, ConnectorProof, HeartbeatContainers, SessionDocumentPlace, SessionInstruction, SessionMembersAsk, SessionMembersOf, SessionNumbersOf, SessionPluginsOf, SessionProjectOf, SessionReport, SessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import { issueUrl, SESSION_PROBLEM_TEXT_MAX, type SessionProblemCode, type SessionStep, sessionStep, type StartLimit, type StartLimitCode, type UnplacedPlugins, type UnplacedPluginsRemaining } from "@nd-factory/contracts/rows/local";
import type { DockerOperation, SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { SessionPartFound } from "@nd-factory/contracts/runtime-channel/session-containers";
import { redact } from "@nd-factory/core/redact";
import type { z } from "zod";
import { RELAY_ROOT } from "./collect.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import type { SettingsCommand } from "./ndf-settings.ts";
import type { SessionFiles } from "./session-image.ts";
import type { CarryReceiver } from "./session-carry-receiver.ts";
import type { InstructionPart } from "./session-manager/entrusted.ts";
import type { InstructionImages, KeptParts } from "./session-manager/instruction-handling.ts";
import type { InstructionState } from "./session-manager/instruction-state.ts";
import type { HandedHandoff } from "./session-handoffs.ts";
import { type Mask, type ReceivedSecrets, type ScreenMask, SECRETS_TMPFS, type SessionValues } from "./session-secrets.ts";

// セッションのコンテナの名前・ラベル・引数の守りと、管理の部品の形。作り、止め、消す手順は session-manager.ts が組み立てる

export const LABEL = "dev.nd-factory";
export const RELAY_VOLUME = "nd-relay";
export const WORK = "/work";
export const HOME = `${WORK}/.nd/home`;
export const SCRIPT = ["bash", "/opt/nd-session/session.sh"] as const;
/** サイドカーのメモリの上限の下限（バイト）。Docker が使えるメモリを読めないときの値も兼ねる */
const SIDECAR_MEMORY_MIN = 4 * 1024 ** 3;

export const SHORT_MS = 60_000;
export const START_MS = 5 * 60_000;
export const LONG_MS = 30 * 60_000;
/** 止めるとき、流している作業が工程の境目に着くのを待つ秒 */
const STOP_WITHIN_SECONDS = 120;
/** 支度をして止める手順を待つ長さ。区切り（150 秒）・引継ぎ（150 秒）・push（リポジトリごとに 60 秒）と会話の停止が収まる長さにする */
const PREPARE_STOP_MS = 15 * 60_000;
/** 強制で止めるとき、会話の ID と止めた実行の番号を残す手順を待つ長さ。過ぎても止める（session-restarts.md の「止める前の支度と強制」） */
const FORCE_STOP_MS = 30_000;
// 止める手順が、支度の段階を出す行の頭（session.sh の stop。session-restarts.md の「支度の進みと切り替え」）
const STEP_PREFIX = "step: ";
/** 裏で用意したイメージの組み立てが失敗したとき、次に試すまでの長さ */
export const PREPARE_RETRY_MS = 30 * 60_000;
export const IMAGE_DIR = "session-image";
/** セッションのコンテナに付ける、主リポジトリのラベル。裏の見回りで、この PC にセッションのあるプロジェクトの Dockerfile を読むのに使う */
export const REPOSITORY_LABEL = `${LABEL}.repository`;
/** イメージに入れた配布物。会話を起動する手順（session.sh の `start`）が、ここから hook を入れ直す */
export const IMAGE_RUNTIME = "/opt/nd-session/nd-runtime.mjs";
/** 前の版の nd ランタイムと設置の手順が、収集コンテナに使っていた版の決まったイメージ。これで作った収集コンテナも最新で作り直す */
export const FORMER_COLLECTOR_IMAGE = "node:24-alpine";

/** session.sh の終了コードが示す失敗の種類。21 と 22 は、ndf設定のリポジトリの変更だけが返す（ndf-setting-pulls.ts） */
export const EXIT_CODES: Readonly<Record<number, SessionProblemCode>> = { 10: "github_login_required", 11: "repo_not_writable", 12: "clone_failed", 13: "claude_login_required", 14: "claude_failed", 15: "issue_authors_open", 17: "repo_not_private", 18: "push_changed", 19: "push_conflict", 20: "push_refused", 21: "visibility_changed", 22: "hand_unknown" };

/** イメージの組み立ての進み具合。`step` は済んだ段の数、`total` は全体の段の数。分からなければ null */
export type ImageProgress = { readonly step: number | null; readonly total: number | null };

/** Dockerfile の最後の段の、組み立ての段の数（BuildKit の `[k/n]` の n と同じ数え方。FROM・RUN・COPY・ADD・WORKDIR を数える） */
export function buildSteps(dockerfile: string): number {
  const lines = dockerfile.split("\n").map((line) => line.trim().toUpperCase());
  const last = lines.findLastIndex((line) => line.startsWith("FROM "));
  return lines.slice(Math.max(0, last)).filter((line) => /^(?:FROM|RUN|COPY|ADD|WORKDIR)\s/.test(line)).length;
}

/** 組み立ての出力から、今の段の番号を拾う（BuildKit の `#5 [3/6] RUN` と、前の組み立て器の `Step 3/6 :`）。名前の付いた段の行は数えない。無ければ null */
export function buildStepIn(text: string): number | null {
  let found: number | null = null;
  for (const m of text.matchAll(/^(?:#\d+ \[(\d+)\/\d+\]|Step (\d+)\/\d+ :)/gm)) found = Number(m[1] ?? m[2]);
  return found;
}

/** サイドカーのメモリの上限（バイト）。Docker が使えるメモリの半分で、4 GB を下回らず、Docker が使えるメモリを超えない。読めなければ（null）4 GB */
export function sidecarMemory(dockerMemory: number | null): number {
  if (dockerMemory === null) return SIDECAR_MEMORY_MIN;
  return Math.min(dockerMemory, Math.max(SIDECAR_MEMORY_MIN, Math.floor(dockerMemory / 2)));
}

/** 続けられる失敗の記録に添えるもの（行 session_container_problem の項目） */
export type ProblemFacts = { readonly session_id?: string; readonly exit_code?: number; readonly cli_failures?: readonly CliFailure[]; /** 動いている中継と、今入っている NDF のメジャーバージョン（session_butler_version_mixed だけ） */ readonly running_major?: number; readonly current_major?: number };
/** 指示の失敗の記録に残すもの */
type SessionTrouble = { readonly step: SessionStep; readonly problem: SessionProblemCode; readonly text: string; readonly relaunched: boolean };
/** 失敗を session_instruction_failed に残す指示 */
export type LoggedInstruction = Extract<SessionInstruction["kind"], "stop" | "delete" | "run">;

/**
 * Docker の決めた操作を、本体の中で直に行うときの受け口。`onOutput` は、打ったコマンドの出力のかたまりを出るたびに受け（イメージの組み立ての進み具合）、
 * `onPull` は置き場のイメージを取り始めたときに呼ばれる。`signal` は、打っている途中のコマンドを止める。`masksLater` は、手順の出力を伏せずに受け、見せる前に呼ぶ側が伏せること
 */
export type OperateWatch = { readonly onOutput?: (text: string) => void; readonly onPull?: () => void; readonly signal?: AbortSignal; readonly masksLater?: true };
export type LocalOperate = (operation: DockerOperation, watch?: OperateWatch) => Promise<unknown>;

export type SessionManagerDeps = {
  /** 状態ディレクトリ（イメージの組み立てに使うファイルを置く） */
  dir: string;
  /** 登録したマシンの ID。このマシンの登録が作ったコンテナを見分けるラベルにする */
  machineId: string;
  docker: CommandRunner;
  /** Docker の決めた操作を直に行う手段（docs/nd-factory/detail/session-container-operations.md の「セッションのコンテナの決めた操作」）。コンテナの中のファイル・CLI・シークレット・証明も、これで置く */
  operate: LocalOperate;
  /** 共有文書の置き場を置く仕事と、クラウドの証明を入れ替える仕事（session-jobs/auth.ts） */
  jobs: Pick<SessionJobs, "place_documents" | "renew_cloud_tokens">;
  /** 収集コンテナの名前 */
  collectorName: string;
  /** nd ランタイムのコンテナが収集コンテナに代わっているか。代わっていれば、収集コンテナを作らない（runtime-container.ts） */
  collectorReplaced?: () => boolean;
  /** 配布物（コンテナの中の hook が使う） */
  bundlePath: string;
  files?: SessionFiles;
  /** 起き直した後に続きから始めるための、指示の状態（session-manager/instruction-state.ts）。省くと、状態を残さない */
  instructionState?: InstructionState;
  /** 指示の処理を任せる相手（runtime-container.ts）。省くと、すべて本体の中で行う */
  instructionPart?: InstructionPart;
  signal?: AbortSignal | undefined;
  wait?: (ms: number) => Promise<void>;
  /** 今の時刻（ミリ秒）。省くと横断の部品の時計。裏での用意を試し直す間隔に使う */
  now?: () => number;
  /** 空いているメモリ（バイト）。省くと OS の値。フロントが新しいセッションのマシンを勧める順に使う */
  freeMemory?: () => number;
  /** 始める途中のセッションに渡すシークレットを受け取る。受け取れなければ投げる */
  receiveSecrets: (session: Pick<SessionInstruction, "session_id" | "generation">) => Promise<SessionSecrets>;
  /** 動いているセッションへ後から足した組を、今の組のすべてとその版で受け取る。受け取れなければ投げる。無ければ後から渡さない */
  receiveGivenSecrets?: (session: Pick<SessionInstruction, "session_id" | "generation">) => Promise<ReceivedSecrets>;
  /** コンテナの置き場のシークレットを入れ替えた。前の組で読めなかったものを読み直す合図に使う */
  onSecretsPlaced?: (sessionId: string) => void;
  /** 始める途中のセッションに渡すクラウドの 1 時間の証明を受け取って置き、以後は期限の前に入れ替える。置けたら真、渡されなければ偽。受け取れなければ投げる */
  receiveCloudTokens: (session: Pick<SessionInstruction, "session_id" | "generation">) => Promise<boolean>;
  /** 「前のセッションから続ける」で始めるセッションに置く引継ぎ文書を受け取る。渡されないか受け取れなければ null */
  receiveHandoff: (session: Pick<SessionInstruction, "session_id" | "generation">) => Promise<HandedHandoff | null>;
  /** クラウドの証明の入れ替えをやめる */
  forgetCloudTokens: (sessionId: string) => void;
  /** 始めるか再開するコンテナの NDF に、ユーザーと所有PC の設定を渡す。渡せなくても、セッションは始める */
  deliverSettings: (sessionId: string) => Promise<void>;
  /** 利用者が PC を休ませているか（止めた印 stop.json がある）。真の間は、始める指示（start・run）を行わずに machine_stopped で返す。省くと休ませていない */
  machineStopped?: () => Promise<boolean>;
  /** 送る知らせができた */
  onReport: () => void;
  /** 続けられる失敗を記録に残す。セッションが分かれば ID を、コマンドの失敗なら終了コード（`exitCodeOf`）を添える */
  onProblem: (reason: string, facts?: ProblemFacts) => void;
  /** プロジェクトのイメージに使う Dockerfile を読んだ。どのコミットの、どの中身（要約値）を使うかをログに残す */
  onProjectDockerfile?: (facts: { readonly repository: string; readonly commit: string; readonly digest: string }) => void;
  /** 通常のコンテナを動かしてよいか（storage-recovery.ts の判定）。偽の間は、始める・再開する指示をイメージの用意の前に断る。省くといつも動かす */
  containersAllowed?: () => boolean;
  /** ミッションのセッションにミッションシナリオを置くか（フィーチャートグル mission_scenarios）。始めるたびに引く。省くと置かない */
  usesMissionScenarios?: () => boolean;
  /** 手順書ごとのフィーチャートグルが On か。On でない手順書は置かない。始めるたびに引く。省くとどれも偽 */
  isScenarioFeatureOn?: (name: string) => boolean;
  /** 開発のセッションに、設定の口の Skill を置くか（フィーチャートグル session_settings）。始めるたびに引く。省くと置かない */
  usesSettingsSkill?: () => boolean;
  /** 本人が入れたプラグインを置くか（フィーチャートグル plugins）。始めるたびと、一覧を受けるたびに引く。省くと置かない */
  usesPlugins?: () => boolean;
  /** 指示でセッションを止めたか消した。再起動の途中なら `isRestarting`。連れて止めた検証環境の名前を返し、無ければ null。投げない */
  onSessionStopped?: (sessionId: string, isRestarting: boolean) => Promise<string | null>;
  /** ミッションの証明で呼ぶ API の origin。フィーチャートグル mission_token が Off なら null で、証明の置き場を作らない。省くと null */
  missionApi?: () => string | null;
  /** ミッションの証明を頼むのをやめ、置いた証明を消す。始めるか止める前に呼ぶ */
  holdMissionToken?: (sessionId: string) => Promise<void>;
  /** フィーチャートグル connectors が On か。真なら、どのセッションのコンテナにも証明の置き場を付け、会話の前にコネクタの証明を受け取る。省くと偽 */
  usesConnectors?: () => boolean;
  /** 始めるか止める前に、コネクタの証明を頼むのをやめ、置いた分を消す */
  holdConnectorProof?: (sessionId: string) => Promise<void>;
  /** 始める途中のセッションの最初のコネクタの証明を受け取って置く。置けなくても投げず、会話は登録の無いまま始める */
  takeConnectorProof?: (sessionId: string) => Promise<void>;
  /** サイドカーで、メモリ不足の強制終了が増えた。`killed` は前に数えてから増えた数、`total` はサイドカーを起動してからの数 */
  onOutOfMemory: (sessionId: string, killed: number, total: number) => void;
  /** 止まっていたセッションを始め直すときに、`/tmp` に消せないものが残った（disk-space.md の「始め直すときに /tmp を空にする」） */
  onTmpNotCleared?: (sessionId: string, left: number, kilobytes: number) => void;
  /** セッションを始められなかったか、会話が始まらずに起こし直した（`relaunched`）。`text` は手順の出力の末尾で、渡した値は伏せてある */
  onStartTrouble?: (sessionId: string, trouble: SessionTrouble) => void;
  /** 止める・削除・続きを流す指示が失敗した。`text` は手順の出力の末尾で、渡した値は伏せてある。値を伏せられないときは空 */
  onInstructionFailed?: (sessionId: string, trouble: SessionTrouble & { readonly instruction: LoggedInstruction }) => void;
  /** 止める指示を受けたか（`received`）、その指示でコンテナを止めた（`stopped`）。再起動で止めるときも呼ぶ */
  onStopProgress?: (sessionId: string, phase: "received" | "stopped") => void;
  /** ストレージが停止の段階にあり、新しいセッションと再開を断るか（disk-space.md の「段階と動き」） */
  startsStopped?: () => boolean;
  /** ストレージの上限で始められなかったときに、待てば空くか、待っても通らないかを測って決める。判定を読めなければ null。省くと読めないのと同じ */
  startLimit?: (code: StartLimitCode) => Promise<StartLimit | null>;
  /** 本物のサイドカーを起こす前に呼ぶ。片付けの一時のサイドカーが同じボリュームを使っていれば止める */
  beforeSidecar?: (sessionId: string) => Promise<void>;
  /** 指示を処理する前に呼ぶ。再開用のコピーを作っている途中なら捨て、作業場所を使う一時のコンテナが無くなるまで待つ */
  releaseCarry?: (sessionId: string) => Promise<void>;
  /** セッションを削除したら呼ぶ。状態ディレクトリにセッションごとに残したもの（別の PC へ引き継がなかったものの一覧と、コンテナの中の大きさ）を消す */
  forgetLeft?: (sessionId: string) => Promise<void>;
  /** 別の PC から移ってくるセッションの、再開用のコピーの受け取りと、会話を起こす直前の確かめ（session-carry-receiver.ts）。無ければ、移ってくるセッションを始めず、確かめずに起こす */
  carryIn?: Pick<CarryReceiver, "receive" | "restore" | "claim" | "release" | "forget">;
};

/** 指示の手順が本体に頼むもの（docker-operations/session-instructions.ts）。サービス・状態ディレクトリ・証明・フィーチャートグルに触れるので、指示をどこで処理しても本体が行う */
export type SessionInstructionParts = Pick<
  SessionManagerDeps,
  | "machineStopped" | "containersAllowed" | "startsStopped" | "startLimit" | "usesMissionScenarios" | "isScenarioFeatureOn" | "usesSettingsSkill" | "usesPlugins" | "missionApi" | "usesConnectors"
  | "onSessionStopped" | "onProblem" | "onStartTrouble" | "onInstructionFailed" | "onStopProgress" | "onProjectDockerfile" | "onOutOfMemory" | "onTmpNotCleared"
  | "forgetCloudTokens" | "holdMissionToken" | "holdConnectorProof" | "takeConnectorProof"
  | "releaseCarry" | "forgetLeft" | "carryIn" | "receiveHandoff" | "deliverSettings" | "beforeSidecar"
> & {
  /** 段階と結果の知らせを、送る列に入れる */
  report(report: SessionReport): void;
  /** 共通のイメージの用意と、主リポジトリのイメージの選び方。裏の用意と、組み立てと失敗の覚えを共にする */
  ensureImage: InstructionImages["ensureImage"];
  projectImageOf: InstructionImages["projectImageOf"];
  /** 本体の見回りと覚えを共にするものを置く */
  readonly kept: Pick<KeptParts, "placeForStart" | "placeReceivedProject" | "refreshHook" | "forgetPlaced">;
  /** コンテナの部分が止めているセッションの、止める前の支度の出力を受け、段階を知らせる。任せていなければ undefined */
  stopOutput(sessionId: string): ((text: string) => void) | undefined;
};

/** ハートビートに載せるコンテナと、`sessions` を上限で切って載せなかった残りの数。切っていなければ無い */
export type SessionContainersState = HeartbeatContainers & { readonly sessions_remaining?: number };

export type SessionManager = {
  /** Docker を使えるかと、このマシンにある自分の作ったコンテナ */
  state(): Promise<SessionContainersState>;
  /** セッションが今、一時停止で凍っているか（session-pause.md の「一時停止の間に止めるもの」）。見回りの `docker exec` が失敗したときに、不具合と見分ける。読めなければ偽。投げない */
  isPaused(sessionId: string): Promise<boolean>;
  /** 動いているミッションのセッションの ID。コンテナが変えられないラベルから読む。Docker を使えなければ空 */
  missions(): Promise<readonly string[]>;
  /** 動いているセッションのコンテナの中で、コマンドを打つ実行器 */
  runnerOf(sessionId: string, command: string): CommandRunner;
  /** 承認の証拠を置くセッション（ミッションのセッション）か。コンテナが無ければ偽、Docker に聞けなければ投げる */
  takesApprovalEvidence(sessionId: string): Promise<boolean>;
  /** 本人の答えの証拠を、コンテナの中の利用者が書けない所へ root で置く（ndf-contract.md の「承認の証拠」）。置けたら真 */
  placeApprovalEvidence(sessionId: string, evidence: ApprovalEvidence): Promise<boolean>;
  /** 動いているセッションの出力から、渡したシークレットの値を伏せる。渡した値が分からなければ null（その出力は送らない） */
  maskOf(sessionId: string): Promise<Mask | null>;
  /** 動いているセッションの端末の文から、渡したシークレットの値を伏せる関数。`join` は、行の並びの上の見た目を除いてつなぐ。渡した値が分からなければ null */
  screenMask(sessionId: string, join: (text: string) => string): Promise<ScreenMask | null>;
  /** 起動してから最後に受けた始める指示の、段階と、途中か。始め終えたか、受けていなければ null */
  startOf(sessionId: string): { readonly step: SessionStep; readonly running: boolean } | null;
  /** 始める指示を終えていないセッションと、止める・消す指示を受けて、止まったとまだ伝えていない（onSessionStopped）セッション */
  underway(): readonly string[];
  /** 動いているセッションのコンテナの置き場へ、クラウドの証明を書く（session.sh の `cloud`）。null なら証明を空にする。書けたら真 */
  placeCloudTokens(sessionId: string, tokens: CloudTokens | null): Promise<boolean>;
  /** 動いているミッションのセッションのコンテナの置き場へ、証明と MCP の登録の形を書く（session.sh の `mission-token`）。null なら置き場ごと消す。できたら真 */
  placeMissionToken(sessionId: string, token: string | null): Promise<boolean>;
  /** 動いているセッションのコンテナの置き場へ、コネクタの証明と MCP の登録の形を書く（session.sh の `connector`）。null なら置き場ごと消す。できたら真 */
  placeConnectorProof(sessionId: string, issued: ConnectorProof | null): Promise<boolean>;
  /**
   * 受け取った指示を裏で処理する。セッションごとに 1 つずつ順に進め、処理の途中の指示と、結果を送っていない指示は二重に受けない。
   * `enabledTeams` は使用するチームの写しで、受け取るたびに置き換える。ここに無いチームのセッションは始めない
   */
  accept(instructions: readonly SessionInstruction[], enabledTeams: readonly string[]): void;
  /** シークレットと証明を、受け取って伏せる値に足す。値を置く決めた操作（docker-operations/session-values.ts）が使う */
  readonly values: SessionValues;
  readonly instructionParts: SessionInstructionParts;
  /** まだ送っていない知らせ */
  reports(): readonly SessionReport[];
  sent(reports: readonly SessionReport[]): void;
  /** 受け取った指示をすべて処理し終えるまで待つ */
  idle(): Promise<void>;
  /** コンテナの部分に任せた指示が、まだ終わっていない */
  entrusting(): boolean;
  /** 指示の処理か、イメージの用意を進めている */
  busy(): boolean;
  /** NDF の認証のログインの前に、セッションのイメージを用意する。まだ無ければ、段を知らせながら組み立てる */
  prepareLogin(onImage: (progress: ImageProgress) => void): Promise<void>;
  /**
   * NDF の認証の CLI を、認証ボリュームだけをマウントした一時のコンテナで打つ `docker` の引数（session.sh の `command`）。
   * 認証ボリュームと中の置き場を用意する。`build` が偽で、イメージがまだ無ければ null（組み立てない）。`name` はログインのコンテナの名前で、付けると役目のラベルも付き、残りを `authHolds` で探せる
   */
  authArgs(command: readonly string[], build: boolean, name?: string): Promise<string[] | null>;
  /**
   * NDF の設定を、ネットワークもボリュームも渡さない一時のコンテナで読む `docker` の引数を作る関数（session.sh の `settings`。標準入力は PC の設定のファイルの中身）。
   * イメージがまだ無ければ null（組み立てない）
   */
  settingsArgs(): Promise<((command: SettingsCommand) => string[]) | null>;
  /**
   * ndf設定のリポジトリの変更と、設定の控えを Pull Request にする `docker` の引数を作る関数（session.sh の `settings-pull`・`settings-pull-state`・`settings-backup`）。
   * 渡す認証情報は GitHub のログインだけで、セッションの作業場所はマウントしない。イメージがまだ無ければ null（組み立てない）
   */
  settingsPullArgs(): Promise<((command: readonly string[]) => string[]) | null>;
  /**
   * Claude アカウントのログインの待ちを残すコンテナを、裏で起動する `docker` の引数（session.sh の `hold`）。
   * 1 段目と 2 段目は、このコンテナへ `authExecArgs` で打つ。`seconds` で自ら終わり、`--rm` で消える。イメージがまだ無ければ組み立てる
   */
  authHoldArgs(name: string, seconds: number): Promise<string[]>;
  /** 待ちを残したコンテナ `name` で、session.sh の `command` を打つ `docker` の引数。標準入力を渡せる */
  authExecArgs(name: string, command: readonly string[]): string[];
  /** このマシンに残っている、ログインのコンテナの名前。Docker を使えなければ null */
  authHolds(): Promise<string[] | null>;
  /**
   * クラウドの自動設定の準備のコンテナを起こす `docker` の引数。nd-factory の共通のイメージだけから作り、プロジェクトの Dockerfile から作ったイメージは使わない。
   * ボリュームも PC のディレクトリもマウントせず、書けるメモリの上の置き場だけを渡す。`seconds` が過ぎると、nd ランタイムが動いていなくても自分で終わって消える
   */
  cloudSetupArgs(name: string, seconds: number): Promise<string[]>;
  /** このマシンに残っている、準備のコンテナの名前。Docker を読めなければ null */
  cloudSetups(): Promise<string[] | null>;
  /**
   * イメージを裏で用意する（session-images.md の「イメージ」）。Docker を使えると分かったら呼ぶ。済んでいるか組み立て中なら何もしない。
   * 失敗したら、しばらくは試し直さない（次のセッションか認証が組み立てを始める）。
   * 用意が済んだら、どのコンテナも使っていない前の版のイメージを消す。返す Promise は、この呼び出しで始めた用意と片付けが済むと解け、失敗しても投げない
   */
  prepareImage(): Promise<void>;
  /**
   * 動いているセッションのコンテナの hook と手順（session.sh）を、今の版に入れ替える。案内は、次に会話が切り替わったときから新しくなる。hook は呼ばれるたびに写しを読むので、会話を起こし直さずに次の hook から効く。
   * 設定に足りない statusLine も入れる（Claude Code は設定の変更を見て読み直す）。
   * コンテナごとに 1 回だけ裏で打ち、失敗したら次に呼ばれたときに試し直す。
   * 入れ替えた後は、呼ばれるたびに写しの中身を確かめ、壊れていれば記録に `session_hook_broken` を残して置き直す
   */
  refreshHooks(sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
  /**
   * 動いているセッションのコンテナで、バトラーの中継が消えていれば立て直す（session.sh の `butler`。docs/nd-factory/detail/decisions.md の「バトラーに替える」）。
   * 動いていれば何も起こさない。相談と、オーガナイザーをまだ立てていないコンテナでは、手順が何もしない。セッションの指示の処理の後に裏で打ち、
   * 打っている間は重ねない。続けて `BUTLER_FAILURES_TO_REPORT` 回失敗したら記録に `session_butler_not_started`（NDF のメジャーバージョンの違いなら `session_butler_version_mixed`）を残し、次に呼ばれたときも試し直す
   */
  keepButlers(sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
  /**
   * 動いているセッションを待機モードに入れる（session.sh の `standby`。docs/nd-factory/detail/session-restarts.md の「待機モード」）。そのセッションの指示の処理の後に裏で打つ。
   * 入れたら、入った時刻を `state` のセッションの `standby_at` に載せる。手順が入る条件を満たさないと返したら何もしない。入っているか、入れる途中なら重ねない
   */
  standby(sessionId: string): void;
  /**
   * 待機モードのセッションを戻す（session.sh の `wake`）。人が文を送ったか答えたときに呼ぶ。文と答えの渡し方は変えず、終わりを待たない。
   * 待機モードでなければ何もしない（起き直した後で、まだ確かめていないセッションでは手順を打ち、手順が何もしない）。失敗したら、次の `keepButlers` で打ち直し、
   * 続けて `WAKE_FAILURES_TO_REPORT` 回失敗したら記録に `session_standby_not_woken` を残す
   */
  wake(sessionId: string): void;
  /**
   * 動いているセッションのコンテナに、共有文書の置き場と `nd-doc` を置く（docs/nd-factory/shared-documents.md の「置き場をコンテナへ伝える」）。
   * `places` に無いセッション（相談など）からは消す。前に置いたものから変わったときだけ裏で打ち、失敗したら次に呼ばれたときに試し直す
   */
  placeDocuments(places: readonly SessionDocumentPlace[], sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
  /**
   * 動いているセッションのコンテナに、短いセッション ID の一覧を置く（docs/nd-factory/detail/session-claude.md の「短いセッション ID」）。
   * `lists` に無いセッションからは消す。前に置いたものから変わったときだけ裏で打ち、失敗したら次に呼ばれたときに試し直す
   */
  placeSessionNumbers(lists: readonly SessionNumbersOf[], sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
  /** 動いているセッションのコンテナに、会話の hook が読むフィーチャートグルの今の値を置く（session-features.ts）。Off なら消す。前に置いたものから変わったときだけ裏で打つ */
  placeSessionFeatures(sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
  /** ハートビートに載せる、持っているメンバーの一覧の版と、確かめ直しの求め（docs/nd-factory/detail/session-claude.md の「チームのメンバーの一覧」）。ハートビートを送るたびに 1 回呼ぶ */
  membersAsk(): SessionMembersAsk;
  /**
   * `membersAsk` への答えを受け取って覚え、動いているセッションのコンテナにメンバーの一覧を置く。`lists` に無いセッションは変わっていないものとし、覚えた一覧のままにする。
   * 前に置いたものから変わったときだけ裏で打つ。置けなければ古い一覧を消し、次に呼ばれたときに試し直す
   */
  placeSessionMembers(lists: readonly SessionMembersOf[], sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
  /**
   * プロジェクトの設定の写しを受け取って覚え、動いているセッションのコンテナに置く（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）。
   * `projects` に無いセッションからは消す。前に置いたものから変わったときだけ、そのセッションの指示の処理の後に裏で打ち、置いたら session.sh の `project` で、増えたサブリポジトリの取得と計画へ加えることを済ませる。
   * 始めるセッションには、覚えた写しを、リポジトリを取得する前に置く。失敗したら次に呼ばれたときに試し直す
   */
  placeSessionProjects(projects: readonly SessionProjectOf[], sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
  /**
   * 本人が入れたプラグインと Skill の一覧を受け取って覚え、動いているセッションのコンテナに置く（docs/nd-factory/plugins.md の「1 つを置くまで」）。
   * `lists` に無いセッションからは消す。`lists` が undefined（読めなかった回）なら、前に置いたものを残す。フィーチャートグルが Off なら、置き場ごと消す。
   * 前に置いたものから変わったときだけ裏で打ち、取得できなかったものは時間を空けて試し直す。返す約束は、裏の配置と写しの片付けが終わると解け、失敗しても投げない
   */
  placeSessionPlugins(lists: readonly SessionPluginsOf[] | undefined, sessions: NonNullable<HeartbeatContainers["sessions"]>): Promise<void>;
  /** セッションに置いてあるプラグインのうち、まだ報告していないもの（ハートビートの placed_plugins） */
  placedPlugins(): AuditPlacedPlugins;
  /** サーバーが受けた報告を、済んだと覚える */
  placedPluginsSent(sent: AuditPlacedPlugins): void;
  /** セッションに置けなかったプラグインと理由の今の全部（ハートビートの unplaced_plugins） */
  unplacedPlugins(): UnplacedPlugins;
  /** 置けなかったもののうち、上限で載せなかった、セッションごとの残りの数（ハートビートの unplaced_plugins_remaining） */
  unplacedPluginsRemaining(): UnplacedPluginsRemaining;
  /**
   * 後から渡したシークレットを、動いているセッションのコンテナの置き場へ入れ替えて置く（docs/nd-factory/detail/secrets.md の「届ける道」）。
   * 今の組のすべてを受け取り、伏せる値に足してから置き、置けたら知らせ secrets_placed を送る。そのセッションの指示の処理の後に順に打つ。
   * 受け取れないか置けなかった版は、版が上がるまで試し直さない
   */
  giveSecrets(wanted: readonly { readonly session_id: string; readonly generation: number; readonly revision: number }[], sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
  /**
   * 動いているサイドカーのメモリの上限を、止めずに今の値へ合わせ、メモリ不足の強制終了が増えていれば知らせる。
   * 上限はサイドカーごとに 1 回だけ合わせ、失敗したら次に呼ばれたときに試し直す。投げない
   */
  checkSidecars(): Promise<void>;
  /** 判断の要らない片付け（disk-space.md の「Docker が止まったときの復旧」の 3）。今は前の版のイメージを消す。投げない */
  cleanup(): Promise<void>;
  /**
   * 収集コンテナの再起動の設定を外し（Docker と一緒に自動で起きないようにする）、止まっていれば起こす（利用者が PC を休ませている間は起こさない）。
   * 無ければ作らない（最初のセッションが作る）。起こすのは通常のコンテナを動かしてよいときだけにする（呼び手が判定を通す）。投げない
   */
  keepCollector(): Promise<void>;
  /** nd ランタイムのコンテナが動かないときに、収集コンテナを作り直す。投げない */
  restoreCollector(): Promise<void>;
  /** nd ランタイムのコンテナに置き換えたので、nd ランタイムが作った収集コンテナを消す。投げない */
  removeCollector(): Promise<void>;
};

export class SessionFailure extends Error {
  readonly code: SessionProblemCode;
  readonly text: string;
  /** 失敗したコマンドの終了コード。コマンドの失敗でなければ undefined */
  readonly exitCode: number | undefined;
  /** ストレージの上限で始められなかったときに、知らせに添えるもの。ほかの失敗と、判定を読めなかったときは undefined */
  readonly limit: StartLimit | undefined;
  constructor(code: SessionProblemCode, text: string, exitCode?: number, limit?: StartLimit) {
    super(code);
    this.code = code;
    this.text = text;
    this.exitCode = exitCode;
    this.limit = limit;
  }
}
/** 失敗したコマンドの結果か、投げられた失敗から、記録に添える終了コードを取り出す。打てなかったときと、コマンドの失敗でないときは空。時間切れは 124 */
export function exitCodeOf(failed: unknown): Pick<ProblemFacts, "exit_code"> {
  const code = failed instanceof SessionFailure ? failed.exitCode : (failed as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "number" && code !== 0 ? { exit_code: code } : {};
}
/** clis.sh の標準エラー出力の「用意できなかった CLI」の行から、クラウドの CLI の失敗した段を読む。知っている名前だけを受け、ほかの出力は写さない。無ければ空 */
export function cliFailuresOf(failed: CommandResult | null | undefined): Pick<ProblemFacts, "cli_failures"> {
  const line = /^用意できなかった CLI: (.*)$/m.exec(failed?.stderr ?? "")?.[1] ?? "";
  const failures = line.split(" ").flatMap((entry) => {
    const [cli, step, code] = entry.split(":");
    return cliFailure.safeParse({ cli, step, exit_code: Number(code) }).data ?? [];
  });
  return failures.length === 0 ? {} : { cli_failures: failures };
}
/** 組み立てが上限の時間を過ぎたか、始め直しても進まなかった */
export class BuildTimedOut extends SessionFailure {}
/** 同じセッションの新しい指示が来た。今の指示をやめる（結果は送らない） */
export class Superseded extends Error {}
/** 出力が進まずに打ち切った */
export class Stalled extends Error {}

/** イメージの組み立ての失敗か。認証のログインが、初回の準備の失敗として知らせる */
export const isImageFailure = (error: unknown): boolean => error instanceof Error && (error as { code?: unknown }).code === "image_failed";

/**
 * 止める前の支度の手順（session.sh の stop）を打つ `docker` の引数と、待つ長さ。強制なら区切りを待たずに、会話の ID と止めた実行の番号だけを残す。
 * セッションの停止と、PC を休ませる操作（pc-stops.ts）が使う
 */
export function stopScript(container: string, repository: string, force: boolean): { readonly args: string[]; readonly timeoutMs: number } {
  return { args: ["exec", container, ...SCRIPT, "stop", repository, String(STOP_WITHIN_SECONDS), ...(force ? ["force"] : [])], timeoutMs: force ? FORCE_STOP_MS : PREPARE_STOP_MS };
}

/** 止める手順の出力の「step: <段階>」の行を、出るたびに `step` へ渡す読み手。`step` が投げても、出力の読みは続ける */
export function stepsOut(step: (step: NonNullable<z.infer<typeof sessionStep>>) => void): (text: string) => void {
  let rest = "";
  return (text) => {
    const lines = `${rest}${text}`.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const at = line.startsWith(STEP_PREFIX) ? sessionStep.safeParse(line.slice(STEP_PREFIX.length).trim()) : null;
      try {
        if (at?.success === true) step(at.data);
      } catch {
        // 新しい世代の指示に替わった。手順が終わった後に打ち切る
      }
    }
  };
}

/** 止める前の支度の打ち切りの印を置く手順（session.sh の interrupt）を打つ `docker` の引数 */
export const interruptScript = (container: string): string[] => ["exec", container, ...SCRIPT, "interrupt"];

/** 動いているコンテナの中で、保存していないものを数える手順（session.sh の unsaved）を打つ `docker` の引数。読むだけで何も変えない */
export const unsavedScript = (container: string): string[] => ["exec", container, ...SCRIPT, "unsaved"];

/** コンテナの名前・ボリュームの名前・ホスト名。どれもセッションの ID だけから決め、作り直しても変えない */
export function sessionNames(sessionId: string, machineId: string) {
  const container = `nd-${sessionId}`;
  return {
    container,
    sidecar: `${container}-docker`,
    work: `${container}-work`,
    images: `${container}-docker`,
    exchange: `${container}-exchange`,
    carry: `${container}-carry`,
    auth: `nd-auth-${machineId}`,
    // NDF_MACHINE と同じ値。NDF が GitHub のラベルに入れるので、50 字までに収まるよう ID の末尾だけにする
    host: `nd-${sessionId.slice(-12)}`,
  };
}

/** コンテナのイメージの ID。コンテナが無いか、Docker に聞けなければ null */
export async function containerImage(docker: CommandRunner, container: string, timeoutMs: number): Promise<string | null> {
  const found = await docker(["container", "inspect", "--format", "{{.Image}}", container], { timeoutMs }).catch(() => null);
  return found?.code === 0 ? found.stdout.trim() || null : null;
}

/** GitHub のログインの、コンテナの中の場所 */
export const GITHUB_LOGIN_DIR = `${HOME}/.config/gh`;
/** 認証ボリュームの中の置き場と、コンテナの中の場所（machine-auth.md の「認証情報の置き場」） */
const AUTH_MOUNTS = [
  ["claude-accounts", `${HOME}/.claude/ndf/accounts`],
  ["claude-shared", `${HOME}/.claude/ndf/shared`],
  ["gh", GITHUB_LOGIN_DIR],
  ["codex", `${HOME}/.codex`],
  ["kiro", `${HOME}/.local/share/kiro-cli`],
] as const;

export const volume = (src: string, dst: string, more = ""): string[] => ["--mount", `type=volume,src=${src},dst=${dst}${more}`];
type AuthPlace = (typeof AUTH_MOUNTS)[number][0];
export const authMounts = (auth: string, places: readonly AuthPlace[] = AUTH_MOUNTS.map(([sub]) => sub)): string[] => AUTH_MOUNTS.flatMap(([sub, dst]) => (places.includes(sub) ? volume(auth, dst, `,volume-subpath=${sub}`) : []));
/** ログインのコンテナ（Claude アカウントの待ちと、デバイスの形の CLI）のラベルの役目。nd ランタイムを起こし直した後に、これで探して消す */
export const AUTH_HOLD_ROLE = "auth-hold";
/** 1 つのログインのための一時のコンテナの名前 */
export const authContainerName = (loginId: string): string => `nd-auth-${loginId}`;
/** クラウドの自動設定の準備のコンテナのラベルの役目。nd ランタイムを起こし直した後に、これで探して消す */
export const CLOUD_SETUP_ROLE = "cloud-setup";
const CLOUD_SETUP_PREFIX = "nd-cloud-";
/** 1 つの準備のための一時のコンテナの名前と、名前から引く準備の ID。準備のコンテナの名前でなければ null */
export const cloudSetupContainer = (setupId: string): string => `${CLOUD_SETUP_PREFIX}${setupId}`;
export const cloudSetupIdOf = (name: string): string | null => (name.startsWith(CLOUD_SETUP_PREFIX) ? name.slice(CLOUD_SETUP_PREFIX.length) : null);
/** セッションの ID を持つラベル。コンテナとボリュームに付ける */
export const SESSION_LABEL = `${LABEL}.session`;

/**
 * nd ランタイムが PC 本体の空きを書く、コンテナの中のファイル（disk-space.md の「NDF との受け渡し」）。自分の分だけをマウントした共有ディレクトリに置き、
 * NDF は環境変数 `NDF_HOST_DISK_FILE` でこのファイルを知る（devbasex/ai-plugins#6751）
 */
export const hostDiskFile = (sessionId: string): string => `${RELAY_ROOT}/${sessionId}/host-disk.json`;

/** コンテナに渡してよい環境変数。値はどれもセッションの ID とリポジトリの名前から決まるか、固定の印（NDF_ASK_SCREEN） */
const ENV_ALLOWED = new Set(["NDF_MACHINE", "ND_RELAY_CONTAINER_NAME", "NDF_ASK_SCREEN", "NDF_HOST_DISK_FILE"]);

/**
 * コンテナを作る引数の最後の守り。渡してよい環境変数は決まった名前と値の組だけで、ホストのファイルとソケットをマウントせず、特権もポートの公開も使わない。
 * 外れる引数があれば投げ、Docker を呼ばない
 */
export function refuseUnsafeArgs(args: readonly string[]): void {
  for (const [i, arg] of args.entries()) {
    const value = args[i + 1] ?? "";
    const bad =
      /^(?:-v|--volume|--privileged|--env-file|--volumes-from|-e|-p|--publish|-P|--publish-all|--pid|--ipc|--userns|--cap-add)(?:=|$)/.test(arg) ||
      (arg === "--env" && !ENV_ALLOWED.has(value.split("=")[0] ?? "")) ||
      (arg === "--env" && !value.includes("=")) ||
      (arg === "--mount" && !/^type=volume,src=[A-Za-z0-9][A-Za-z0-9_.-]*,dst=/.test(value)) ||
      (arg === "--tmpfs" && value !== SECRETS_TMPFS) ||
      (arg === "--network" && value === "host") ||
      (arg === "--device" && value !== "/dev/net/tun") ||
      /^--(?:env|mount|tmpfs|network|device)=/.test(arg);
    if (bad) throw new Error(`コンテナに渡せない引数: ${arg}`);
  }
}

export const tail = (text: string): string =>
  text
    // eslint-disable-next-line no-control-regex -- 端末の色と進み具合の制御文字を落とす
    .replaceAll(/\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f]/g, "")
    .trim()
    .slice(-SESSION_PROBLEM_TEXT_MAX);
export const textOf = (result: CommandResult): string => tail(`${result.stdout}\n${result.stderr}`);
/** 出力を 1 行ずつ伏せ字に通す */
export const maskLines = (text: string): string =>
  text
    .split("\n")
    .map((line) => String(redact(line)))
    .join("\n");

/** session.sh の consult-issue の出力から、作った Issue の URL を作った順に拾う。形の正本に合わないものは落とす */
export function handedUrls(stdout: string): string[] {
  return [...stdout.matchAll(/^issue: (\S+)$/gm)].map((m) => m[1]!).filter((url) => issueUrl.safeParse(url).success);
}

/** コンテナが起きているか。一時停止で凍っているものも、止めるか消すまでは起きている */
export const isUp = (found: Pick<SessionPartFound, "running" | "paused"> | null): boolean => found !== null && (found.running || found.paused);
export const CONSULT_REPO_LABEL = `${LABEL}.consult-repo`;
export const CONSULT_BRANCH_LABEL = `${LABEL}.consult-branch`;
/** `ndf ask` の質問を、フロントが読んで回答を返す印（decisions.md の「質問を会話の中で受ける」）。無ければ会話は標準の質問で聞く */
export const ASK_SCREEN_ENV = "NDF_ASK_SCREEN=1";

/** ミッションのセッションのブランチ（mission/<セッションの ID>）。ミッションのセッションでなければ null */
export const missionBranchOf = (i: Pick<SessionInstruction, "consultation" | "branch">): string | null => (i.consultation?.mission === true ? i.branch : null);
/** テーマの相談（ミッションのセッションでない相談）か。開発の工程を流さない */
export const isThemeTalk = (i: Pick<SessionInstruction, "consultation" | "branch">): boolean => i.consultation !== undefined && missionBranchOf(i) === null;
