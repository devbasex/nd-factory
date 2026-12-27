import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { freemem } from "node:os";
import { join } from "node:path";
import { APPROVAL_EVIDENCE_DIR, APPROVAL_EVIDENCE_MODE, type ApprovalEvidence, approvalEvidenceFile } from "@nd-factory/contracts/approval-evidence";
import { clisOfSecretNames, type CloudTokens, type HeartbeatContainers, type SessionCli, type SessionDocumentPlace, type SessionInstruction, type SessionNumbersOf, type SessionProjectOf, type SessionReport, type SessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import { branchName, CONSULTATION_DIFF_BYTES_MAX, type ProjectImageProblem, CONSULTATION_DIFF_FILES_MAX, type ConsultationDiff, diffBytes, hasUnsavedWork, issueUrl, REPOSITORY_BRANCHES_MAX, type RepositoryFacts, SESSION_CONTAINERS_MAX, SESSION_PROBLEM_TEXT_MAX, type SessionProblemCode, type SessionStep, sessionStep, type StopLeft, stopLeft, type UnsavedWork, unsavedWork } from "@nd-factory/contracts/rows/local";
import { missionBranch } from "@nd-factory/contracts/rows/local/consultations";
import { createClock } from "@nd-factory/core/clock";
import { redact } from "@nd-factory/core/redact";
import { sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import missionScenarioFiles from "@nd-factory/contracts/generated/mission-scenario-files.json" with { type: "json" };
import { commitSha, githubLogin, utcDateTime } from "@nd-factory/contracts/values";
import { z } from "zod";
import { RELAY_ROOT } from "./collect.ts";
import { dropOwnBuildCache } from "./build-cache.ts";
import { type CommandResult, type CommandRunner, receiveFile } from "./command.ts";
import { readDockerMemory } from "./concurrency.ts";
import type { SettingsCommand } from "./ndf-settings.ts";
import { onboardingDefinitions } from "./onboarding-command.ts";
import { PROJECT_DOCKERFILE_LABEL, PROJECT_DOCKERFILE_NONE, PROJECT_IMAGE_NAME, projectBuildArgs, projectDockerfileDigest, projectImageTag } from "./project-image.ts";
import { DOCUMENT_ENTRY, DOCUMENT_PLACE_FILE, placeDocumentsArgs } from "./shared-documents.ts";
import { SESSION_NUMBERS_FILE } from "./session-numbers.ts";
import { SESSION_PROJECT_FILE } from "./session-project.ts";
import { SESSION_LANGUAGE_FILE, sessionLanguageText } from "./session-language.ts";
import { COLLECTOR_IMAGE, contentTag, IMAGE_MAX_AGE_MS, parsePublishedImage, PUBLISHED_SESSION_IMAGE, readSessionFiles, SESSION_IMAGE_LABEL, SESSION_IMAGE_NAMES, sessionBuildArgs, type SessionFiles, sessionImageTags, SIDECAR_DOCKER_CONFIG, SIDECAR_DOCKER_CONFIG_LABEL, SIDECAR_DOCKER_CONFIG_PATH, SIDECAR_DOCKER_CONFIG_VERSION, SIDECAR_IMAGE, writeImageContext } from "./session-image.ts";
import { CarryRefused } from "./session-carry-git.ts";
import type { CarryReceiver } from "./session-carry-receiver.ts";
import type { HandedHandoff } from "./session-handoffs.ts";
import { hasSecretsTmpfs, type Mask, maskedResult, maskOf, type ReceivedSecrets, SECRETS_FILE, SECRETS_LOADER, SECRETS_TMPFS, valuesIn } from "./session-secrets.ts";
import { ndfInSession } from "./session-shell.ts";
import { NARROW_INNER_USER, needsNarrowIds, placeNarrowIds } from "./sidecar-ids.ts";
import { isErrno } from "./state.ts";

// フロントからの指示で、セッションのコンテナを作り、止め、起こし直し、消す（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）。
// どの手順も「済んでいれば飛ばす」形で、同じ指示を何度受けても、途中で落ちても、コンテナは 1 つのままになる。
// 登録の token と端末キーは、この部品に渡さない（I29）。触れるのは、自分のラベルの付いたコンテナとボリュームだけ

export const LABEL = "dev.nd-factory";
export const RELAY_VOLUME = "nd-relay";
const WORK = "/work";
const HOME = `${WORK}/.nd/home`;
export const SCRIPT = ["bash", "/opt/nd-session/session.sh"] as const;
/** Claude アカウントのログインの待ちを残すコンテナのラベルの役目。nd ランタイムを起こし直した後に、これで探して消す */
const AUTH_HOLD_ROLE = "auth-hold";
/** ボリュームの一部だけをマウントできる最初の Docker */
const DOCKER_MIN_MAJOR = 26;
/** 相談のリポジトリの受け渡しのボリュームを、一時のコンテナの中でマウントする場所 */
const EXCHANGE = "/nd-exchange";
/** サイドカーのメモリの上限の下限（バイト）。Docker が使えるメモリを読めないときの値も兼ねる */
const SIDECAR_MEMORY_MIN = 4 * 1024 ** 3;
/** サイドカーの cgroup（v2）の出来事の数。`oom_kill` が、メモリ不足で強制終了されたプロセスの数 */
const MEMORY_EVENTS = "/sys/fs/cgroup/memory.events";

const SHORT_MS = 60_000;
const START_MS = 5 * 60_000;
const LONG_MS = 30 * 60_000;
/** 会話を起こす手順 `start` の上限。会話が始まらなければ 1 回起こし直すので、待ちが 2 回分ある */
const START_CLAUDE_MS = 10 * 60_000;
/** バトラーの立て直しが続けて何回失敗したら、記録に残すか */
const BUTLER_FAILURES_TO_REPORT = 3;
/** NDF の更新を待つ長さ。中の手順が自分で打ち切る長さの合計より長くする */
const NDF_UPDATE_MS = 10 * 60_000;
/** AI の CLI を最新にするのを待つ長さ。過ぎたら、今ある版で始める */
const CLI_UPDATE_MS = 15 * 60_000;
/** 裏での用意が済んだ後、イメージの古さを確かめ直す間隔 */
const IMAGE_CHECK_MS = 60 * 60_000;
/** イメージの組み立ての出力がこの長さ進まなければ、止まったとみて打ち切る */
const BUILD_STALL_MS = 120_000;
/** 止まった組み立てを始め直す回数 */
const BUILD_RETRIES = 1;
/** 止めるとき、流している作業が工程の境目に着くのを待つ秒 */
const STOP_WITHIN_SECONDS = 120;
/** 支度をして止める手順を待つ長さ。区切り（150 秒）・引継ぎ（150 秒）・push（リポジトリごとに 60 秒）と会話の停止が収まる長さにする */
const PREPARE_STOP_MS = 15 * 60_000;
/** 強制で止めるとき、会話の ID と止めた実行の番号を残す手順を待つ長さ。過ぎても止める（session-restarts.md の「止める前の支度と強制」） */
const FORCE_STOP_MS = 30_000;
// 止める手順が、支度で済まなかったもの（push できなかったブランチ・区切れなかった実行）を出す行の頭（session.sh の stop）
const LEFT_PREFIX = "left: ";
/** 会話を起こす手順が、会話が始まらずに 1 回起こし直したときに出す行の頭。続きは理由（session.sh の `unstarted`） */
const RELAUNCHED_PREFIX = "relaunched: ";
/** 待機モードに入る手順を待つ長さ。引継ぎ（150 秒）と、バトラーと計画の停止が収まる長さにする */
const STANDBY_MS = 5 * 60_000;
/** 待機モードから戻す手順が続けて何回失敗したら、記録に残すか */
const WAKE_FAILURES_TO_REPORT = 3;
// 待機モードの手順と、バトラーを立て直す手順が、入った時刻を出す行の頭（session.sh の standby・butler。session-restarts.md の「待機モード」）
const STANDBY_PREFIX = "standby_at: ";
// 止める手順が、支度の段階を出す行の頭（session.sh の stop。session-restarts.md の「支度の進みと切り替え」）
const STEP_PREFIX = "step: ";
/** 裏で用意したイメージの組み立てが失敗したとき、次に試すまでの長さ */
const PREPARE_RETRY_MS = 30 * 60_000;
/** サイドカーの Docker が応えるまでに試す回数（1 秒おき） */
const SIDECAR_TRIES = 60;
const IMAGE_DIR = "session-image";
/** 前の版を片付けるイメージの名前 */
const OWN_IMAGES: readonly string[] = Object.values(SESSION_IMAGE_NAMES);
/** オンボーディングのシナリオの定義と上限を置くファイル（session.sh の onboarding）。ミッションのセッションにだけ置き、中の利用者は読むだけ */
const ONBOARDING_FILE = "/opt/nd-session/onboarding.json";
/** 前の版が相談のコンテナに root で置いた、MCP・コネクタ・claude.ai の道具を断つ Claude Code の管理の設定。今は置かず、残っていれば消す（#2416） */
const OLD_MANAGED_SETTINGS_FILE = "/etc/claude-code/managed-settings.json";
/** セッションの利用者（イメージの USER）。作業場所の持ち主 */
const SESSION_USER = "node";
/** 共通のイメージで始めた理由を置くファイル（session.sh の project_image）。コンテナの中の利用者は書き換えられない */
const PROJECT_IMAGE_FILE = "/opt/nd-session/project-image.json";
/** サイドカーを起こせず、Docker の無いまま始めた理由を置くファイル（session.sh の docker_problem）。ミッションのセッションにだけ置き、中の利用者は読むだけ */
const DOCKER_PROBLEM_FILE = "/opt/nd-session/docker-problem.json";
/** セッションのコンテナに付ける、主リポジトリのラベル。裏の見回りで、この PC にセッションのあるプロジェクトの Dockerfile を読むのに使う */
export const REPOSITORY_LABEL = `${LABEL}.repository`;
/** プロジェクトのイメージの起動の確かめ（project-images.md の「プロジェクトのイメージ」）。セッションの利用者で、会話の道具が起動する */
const PROJECT_IMAGE_CHECK = 'test "$(id -un)" = node && claude --version && ndf --version && tmux -V';
/** 組み立ての失敗の理由に添える、出力の末尾の行の数 */
const PROJECT_BUILD_TAIL_LINES = 20;
/** session.sh の project-dockerfile の答え */
const projectDockerfileAnswer = z.object({ commit: commitSha, dockerfile: z.string().nullable() });
/** コンテナの中の hook が呼ぶ配布物の写し（`hook-install` が置く） */
const HOOK_RUNTIME = `${HOME}/.local/state/nd-runtime/nd-runtime.mjs`;
/** イメージに入れた配布物。会話を起動する手順（session.sh の `start`）が、ここから hook を入れ直す */
export const IMAGE_RUNTIME = "/opt/nd-session/nd-runtime.mjs";
/** 写しを入れ替え、その写しで設定（hook と statusLine など）を入れ直す。まだ写しが無ければ変えない */
const REPLACE_HOOK = `test -f "$1" || exit 0; ${receiveFile("600")}; node "$1" hook-install > /dev/null`;
/** コンテナの tmux の設定。tmux のサーバーが起動するときに読む */
const TMUX_CONF = "/etc/tmux.conf";
/** AI の CLI を最新にする手順を置く場所。始めるときと再開するときに今の版を置いて、root で打つ */
const CLIS_SCRIPT = "/opt/nd-session/clis.sh";
/** 前の版の nd ランタイムと設置の手順が、収集コンテナに使っていた版の決まったイメージ。これで作った収集コンテナも最新で作り直す */
export const FORMER_COLLECTOR_IMAGE = "node:24-alpine";
/** コンテナの中の手順を入れ替え、その手順で `ndf`・`nd-approvals`・`claude` の入口と、シークレットの読み込みのスクリプトを置く */
const REPLACE_SCRIPT = `${receiveFile("644")}; bash "$1" ndf-entry && bash "$1" approvals-entry && bash "$1" secrets-entry && exec bash "$1" claude-entry`;

/**
 * 承認の証拠の置き場が無ければ作り、ファイルを置く。読むだけなら中の利用者にもできる。
 * umask が 0 の Docker（rootless など）では、書きかけのファイルをだれでも開けて、置いた後も書けるので、umask を決めてから書く
 */
const RECEIVE_APPROVAL_FILE = `umask 022; test -d ${APPROVAL_EVIDENCE_DIR} || mkdir -m 755 ${APPROVAL_EVIDENCE_DIR} || exit 1; ${receiveFile("644")}`;

/** `nd-doc` の入口。hook と同じ写しを先に使うので、nd ランタイムを更新すると、動いているコンテナでも新しい版になる。写しが動かなければ、イメージの版を使う（session.sh の `runtime`） */
const DOCUMENT_ENTRY_TEXT = `#!/bin/sh\nexec ${SCRIPT.join(" ")} runtime nd-doc "$@"`;

/** `/tmp` の中身を消し、消せずに残った数と量（KB）を出す */
const CLEAR_TMP = 'find /tmp -mindepth 1 -delete 2>/dev/null; echo "$(find /tmp -mindepth 1 2>/dev/null | wc -l) $(du -sk /tmp 2>/dev/null | cut -f1)"';

/** 渡したシークレットの一覧を読む。渡していなければ何も出さない */
const READ_SECRETS = `test ! -e ${SECRETS_FILE} || cat ${SECRETS_FILE}`;

/** session.sh の終了コードが示す失敗の種類。21 と 22 は、ndf設定のリポジトリの変更だけが返す（ndf-setting-pulls.ts） */
const EXIT_CODES: Readonly<Record<number, SessionProblemCode>> = { 10: "github_login_required", 11: "repo_not_writable", 12: "clone_failed", 13: "claude_login_required", 14: "claude_failed", 15: "issue_authors_open", 17: "repo_not_private", 18: "push_changed", 19: "push_conflict", 20: "push_refused", 21: "visibility_changed", 22: "hand_unknown" };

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
/** 相談の受け渡しの一時のコンテナで、session.sh の手順を 1 つ打つ */
type ExchangeStep = (command: readonly string[], otherwise: SessionProblemCode) => Promise<string>;
/** 作業場所を作り直す一時のコンテナで、作業場所のボリュームを置く場所。イメージの /work を写せるよう、別の場所にする */
const FRESH_WORK = "/nd-fresh-work";
/** 相談の材料に入れる、閉じた Issue の日数（work-repository.md の「材料を足す」） */
const MATERIAL_CLOSED_DAYS = 30;

/** `docker create` と `docker update` に渡すメモリの上限。スワップは、メモリと同じ量を足す */
const memoryArgs = (memory: number): string[] => ["--memory", String(memory), "--memory-swap", String(memory * 2)];

export type SessionManagerDeps = {
  /** 状態ディレクトリ（イメージの組み立てに使うファイルを置く） */
  dir: string;
  /** 登録したマシンの ID。このマシンの登録が作ったコンテナを見分けるラベルにする */
  machineId: string;
  docker: CommandRunner;
  /** 収集コンテナの名前 */
  collectorName: string;
  /** nd ランタイムのコンテナが収集コンテナに代わっているか。代わっていれば、収集コンテナを作らない（runtime-container.ts） */
  collectorReplaced?: () => boolean;
  /** 配布物（コンテナの中の hook が使う） */
  bundlePath: string;
  files?: SessionFiles;
  /** 反映のパイプラインが置いたセッションのイメージ（`<置き場>:<タグ>@sha256:<64 桁>`）。省くと束ねたときに入れた値、null なら取らずに組み立てる */
  published?: string | null;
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
  deliverSettings: (sessionId: string, container: string) => Promise<void>;
  /** 利用者が PC を休ませているか（止めた印 stop.json がある）。真の間は、始める指示（start・run）を行わずに machine_stopped で返す。省くと休ませていない */
  machineStopped?: () => Promise<boolean>;
  /** 送る知らせができた */
  onReport: () => void;
  onProblem: (reason: string) => void;
  /** プロジェクトのイメージに使う Dockerfile を読んだ。どのコミットの、どの中身（要約値）を使うかをログに残す */
  onProjectDockerfile?: (facts: { readonly repository: string; readonly commit: string; readonly digest: string }) => void;
  /** 通常のコンテナを動かしてよいか（storage-recovery.ts の判定）。偽の間は、始める・再開する指示をイメージの用意の前に断る。省くといつも動かす */
  containersAllowed?: () => boolean;
  /** ミッションのセッションにミッションシナリオを置くか（フィーチャートグル mission_scenarios）。始めるたびに引く。省くと置かない */
  usesMissionScenarios?: () => boolean;
  /** ミッションの証明で呼ぶ API の origin。フィーチャートグル mission_token が Off なら null で、証明の置き場を作らない。省くと null */
  missionApi?: () => string | null;
  /** ミッションの証明を頼むのをやめ、置いた証明を消す。始めるか止める前に呼ぶ */
  holdMissionToken?: (sessionId: string) => Promise<void>;
  /** サイドカーで、メモリ不足の強制終了が増えた。`killed` は前に数えてから増えた数、`total` はサイドカーを起動してからの数 */
  onOutOfMemory: (sessionId: string, killed: number, total: number) => void;
  /** 止まっていたセッションを始め直すときに、`/tmp` に消せないものが残った（disk-space.md の「始め直すときに /tmp を空にする」） */
  onTmpNotCleared?: (sessionId: string, left: number, kilobytes: number) => void;
  /** セッションを始められなかったか、会話が始まらずに起こし直した（`relaunched`）。`text` は手順の出力の末尾で、渡した値は伏せてある */
  onStartTrouble?: (sessionId: string, trouble: { readonly step: SessionStep; readonly problem: SessionProblemCode; readonly text: string; readonly relaunched: boolean }) => void;
  /** ストレージが停止の段階にあり、新しいセッションと再開を断るか（disk-space.md の「段階と動き」） */
  startsStopped?: () => boolean;
  /** 本物のサイドカーを起こす前に呼ぶ。片付けの一時のサイドカーが同じボリュームを使っていれば止める */
  beforeSidecar?: (sessionId: string) => Promise<void>;
  /** 指示を処理する前に呼ぶ。再開用のコピーを作っている途中なら捨て、作業場所を使う一時のコンテナが無くなるまで待つ */
  releaseCarry?: (sessionId: string) => Promise<void>;
  /** セッションを削除したら呼ぶ。別の PC へ引き継がなかったものの一覧を消す */
  forgetLeft?: (sessionId: string) => Promise<void>;
  /** 別の PC から移ってくるセッションの、再開用のコピーの受け取りと、会話を起こす直前の確かめ（session-carry-receiver.ts）。無ければ、移ってくるセッションを始めず、確かめずに起こす */
  carryIn?: Pick<CarryReceiver, "receive" | "restore" | "claim" | "release" | "forget">;
};

export type SessionManager = {
  /** Docker を使えるかと、このマシンにある自分の作ったコンテナ */
  state(): Promise<HeartbeatContainers>;
  /**
   * 相談のセッションの、push していない差分（work-repository.md の「書く前の差分」）。無ければ null。相談でないか、ラベルの無い前のコンテナか、読めなければ undefined
   */
  consultationDiff(sessionId: string): Promise<ConsultationDiff | null | undefined>;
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
  /** 動いているセッションのコンテナの置き場へ、クラウドの証明を書く（session.sh の `cloud`）。null なら証明を空にする。書けたら真 */
  placeCloudTokens(sessionId: string, tokens: CloudTokens | null): Promise<boolean>;
  /** 動いているミッションのセッションのコンテナの置き場へ、証明と MCP の登録の形を書く（session.sh の `mission-token`）。null なら置き場ごと消す。できたら真 */
  placeMissionToken(sessionId: string, token: string | null): Promise<boolean>;
  /**
   * 受け取った指示を裏で処理する。セッションごとに 1 つずつ順に進め、処理の途中の指示と、結果を送っていない指示は二重に受けない。
   * `enabledTeams` は使用するチームの写しで、受け取るたびに置き換える。ここに無いチームのセッションは始めない
   */
  accept(instructions: readonly SessionInstruction[], enabledTeams: readonly string[]): void;
  /** まだ送っていない知らせ */
  reports(): readonly SessionReport[];
  sent(reports: readonly SessionReport[]): void;
  /** 受け取った指示をすべて処理し終えるまで待つ */
  idle(): Promise<void>;
  /** 指示の処理か、イメージの用意を進めている */
  busy(): boolean;
  /**
   * NDF の認証の CLI を、認証ボリュームだけをマウントした一時のコンテナで打つ `docker` の引数（session.sh の `command`）。
   * 認証ボリュームと中の置き場を用意する。`build` が偽で、イメージがまだ無ければ null（組み立てない）。`name` はコンテナの名前（止めるときに使う）
   */
  authArgs(command: readonly string[], build: boolean, name?: string, onImage?: (progress: ImageProgress) => void): Promise<string[] | null>;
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
  authHoldArgs(name: string, seconds: number, onImage?: (progress: ImageProgress) => void): Promise<string[]>;
  /** 待ちを残したコンテナ `name` で、session.sh の `command` を打つ `docker` の引数。標準入力を渡せる */
  authExecArgs(name: string, command: readonly string[]): string[];
  /** このマシンが残した、ログインの待ちのコンテナの名前。Docker を使えなければ null */
  authHolds(): Promise<string[] | null>;
  /**
   * 止まったセッションの再開用のコピーをまとめる一時のコンテナを、裏で起動する `docker` の引数（session.sh の `hold`）。
   * 作業場所と、会話ログの置き場の自分の分を読むだけでマウントし、外とつながらない。認証ボリュームは渡さない。止まったコンテナが無ければ null
   */
  carryArgs(sessionId: string, seconds: number): Promise<string[] | null>;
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
   * 打っている間は重ねない。続けて `BUTLER_FAILURES_TO_REPORT` 回失敗したら記録に `session_butler_not_started` を残し、次に呼ばれたときも試し直す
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
  /**
   * プロジェクトの設定の写しを受け取って覚え、動いているセッションのコンテナに置く（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）。
   * `projects` に無いセッションからは消す。前に置いたものから変わったときだけ、そのセッションの指示の処理の後に裏で打ち、置いたら session.sh の `project` で、増えたサブリポジトリの取得と計画へ加えることを済ませる。
   * 始めるセッションには、覚えた写しを、リポジトリを取得する前に置く。失敗したら次に呼ばれたときに試し直す
   */
  placeSessionProjects(projects: readonly SessionProjectOf[], sessions: NonNullable<HeartbeatContainers["sessions"]>): void;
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

class SessionFailure extends Error {
  readonly code: SessionProblemCode;
  readonly text: string;
  constructor(code: SessionProblemCode, text: string) {
    super(code);
    this.code = code;
    this.text = text;
  }
}
/** 組み立てが上限の時間を過ぎたか、始め直しても進まなかった */
class BuildTimedOut extends SessionFailure {}
/** 同じセッションの新しい指示が来た。今の指示をやめる（結果は送らない） */
class Superseded extends Error {}
/** 出力が進まずに打ち切った */
class Stalled extends Error {}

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

/** 手順の出力の「standby_at: <時刻>」の行から、待機モードに入った時刻。無ければ null */
function standbyAtOf(stdout: string): string | null {
  const line = stdout.split("\n").find((l) => l.startsWith(STANDBY_PREFIX));
  const at = line?.slice(STANDBY_PREFIX.length).trim();
  return at !== undefined && utcDateTime.safeParse(at).success ? at : null;
}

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
const GITHUB_LOGIN_DIR = `${HOME}/.config/gh`;
/** 認証ボリュームの中の置き場と、コンテナの中の場所（machine-auth.md の「認証情報の置き場」） */
const AUTH_MOUNTS = [
  ["claude-accounts", `${HOME}/.claude/ndf/accounts`],
  ["claude-shared", `${HOME}/.claude/ndf/shared`],
  ["gh", GITHUB_LOGIN_DIR],
  ["codex", `${HOME}/.codex`],
  ["kiro", `${HOME}/.local/share/kiro-cli`],
] as const;

const volume = (src: string, dst: string, more = ""): string[] => ["--mount", `type=volume,src=${src},dst=${dst}${more}`];
type AuthPlace = (typeof AUTH_MOUNTS)[number][0];
const authMounts = (auth: string, places: readonly AuthPlace[] = AUTH_MOUNTS.map(([sub]) => sub)): string[] => AUTH_MOUNTS.flatMap(([sub, dst]) => (places.includes(sub) ? volume(auth, dst, `,volume-subpath=${sub}`) : []));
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

const tail = (text: string): string =>
  text
    // eslint-disable-next-line no-control-regex -- 端末の色と進み具合の制御文字を落とす
    .replaceAll(/\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f]/g, "")
    .trim()
    .slice(-SESSION_PROBLEM_TEXT_MAX);
const textOf = (result: CommandResult): string => tail(`${result.stdout}\n${result.stderr}`);
/** 出力を 1 行ずつ伏せ字に通す */
const maskLines = (text: string): string =>
  text
    .split("\n")
    .map((line) => String(redact(line)))
    .join("\n");

/** session.sh の consult-issue の出力から、作った Issue の URL を作った順に拾う。形の正本に合わないものは落とす */
export function handedUrls(stdout: string): string[] {
  return [...stdout.matchAll(/^issue: (\S+)$/gm)].map((m) => m[1]!).filter((url) => issueUrl.safeParse(url).success);
}

/** session.sh の clone の出力から、フロントへ知らせる値を拾う。読めなければ undefined。形の正本に合わないブランチの名前は落とす */
function repositoryFactsOf(stdout: string): RepositoryFacts | undefined {
  const ndf = /^ndf: (yes|no)$/m.exec(stdout)?.[1];
  if (ndf === undefined) return undefined;
  const branches = [...stdout.matchAll(/^branch: (.+)$/gm)].map((m) => String(m[1])).filter((name) => branchName.safeParse(name).success);
  const login = githubLogin.safeParse(/^login: (.+)$/m.exec(stdout)?.[1]).data;
  return { ndf: ndf === "yes", branches: branches.slice(0, REPOSITORY_BRANCHES_MAX), ...(login === undefined ? {} : { github_login: login }) };
}

const UNCOUNTED: UnsavedWork = { changes: 0, commits: 0, stashes: 0, unknown: true };
const sameUnsaved = (a: UnsavedWork, b: UnsavedWork | null): boolean => b !== null && a.changes === b.changes && a.commits === b.commits && a.stashes === b.stashes && a.unknown === b.unknown;

// secrets は、シークレットの置き場を持つか。この機能より前に作ったコンテナは持たない
// memory は、メモリの上限（バイト）
// consult は、相談のリポジトリとブランチのラベルを持つか。差分を読むときに使う。この機能より前に作った相談のコンテナは持たない
// mission は、ミッションのセッションのブランチのラベルを持つか。承認の証拠を置くかを決めるときに使う
// github は、GitHub のログインの置き場をマウントしているか。前の版が作った相談のコンテナは持たない
// asks は、`ndf ask` の質問と承認をフロントで受ける印（ASK_SCREEN_ENV）を持つか。前の版が作ったミッションのセッションのコンテナは持たない
type Inspected = { readonly running: boolean; readonly memory: number; readonly image: string; readonly secrets: boolean; readonly consult: boolean; readonly mission: boolean; readonly github: boolean; readonly asks: boolean; readonly dockerfile: string; readonly dockerConfig: string | null };
/** セッションに使うイメージ。dockerfile はコンテナのラベルに付けるプロジェクトの Dockerfile の要約値、problem は共通のイメージに戻した理由 */
type ProjectChoice = { readonly image: string; readonly dockerfile: string; readonly problem?: ProjectImageProblem };
const CONSULT_REPO_LABEL = `${LABEL}.consult-repo`;
const CONSULT_BRANCH_LABEL = `${LABEL}.consult-branch`;
/** `ndf ask` の質問を、フロントが読んで回答を返す印（decisions.md の「質問を会話の中で受ける」）。無ければ会話は標準の質問で聞く */
const ASK_SCREEN_ENV = "NDF_ASK_SCREEN=1";

/** ミッションのセッションのブランチ（mission/<セッションの ID>）。ミッションのセッションでなければ null */
const missionBranchOf = (i: Pick<SessionInstruction, "consultation" | "branch">): string | null => (i.consultation?.mission === true ? i.branch : null);
/** テーマの相談（ミッションのセッションでない相談）か。開発の工程を流さない */
const isThemeTalk = (i: Pick<SessionInstruction, "consultation" | "branch">): boolean => i.consultation !== undefined && missionBranchOf(i) === null;

// consult-diff の出力。上限で切るのは diffOf
const rawDiff = z
  .strictObject({
    commit: commitSha,
    base: commitSha.nullable(),
    behind: z.boolean(),
    files: z.array(z.strictObject({ path: z.string().min(1).max(1024), change: z.enum(["added", "modified", "deleted"]), patch: z.string().nullable(), cut: z.boolean() })),
  })
  .nullable();

/** consult-diff の出力を、送る形にする。ファイルの数か本文の合計が上限を超えたら、そこで切って complete を偽にする。読めなければ undefined */
export function diffOf(stdout: string): ConsultationDiff | null | undefined {
  let parsed: z.infer<typeof rawDiff>;
  try {
    const read = rawDiff.safeParse(JSON.parse(stdout));
    if (!read.success) return undefined;
    parsed = read.data;
  } catch {
    return undefined;
  }
  if (parsed === null) return null;
  const files: ConsultationDiff["files"] = [];
  let complete = parsed.files.length <= CONSULTATION_DIFF_FILES_MAX;
  for (const { path, change, patch, cut } of parsed.files.slice(0, CONSULTATION_DIFF_FILES_MAX)) {
    const fits = complete && !cut && diffBytes([...files, { patch }]) <= CONSULTATION_DIFF_BYTES_MAX;
    if (!fits) complete = false;
    files.push({ path, change, patch: fits ? patch : null });
  }
  return { commit: parsed.commit, base: parsed.base, behind: parsed.behind, complete, files };
}

export function createSessionManager(deps: SessionManagerDeps): SessionManager {
  const { docker, machineId, signal } = deps;
  const now = deps.now ?? createClock().epochMs;
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const working = new Set<string>();
  const latest = new Map<string, number>();
  const tails = new Map<string, Promise<void>>();
  // 支度をしている止める手順の、指示の世代とコンテナ。新しい世代の指示（取りやめか強制への切り替え）が来たら、打ち切りの印を置く
  const preparing = new Map<string, { readonly generation: number; readonly container: string }>();
  let pending: SessionReport[] = [];
  let image: Promise<string> | null = null;
  /** 組み立てを待っている人と、最後の進み具合（後から待ち始めた人にもすぐ渡す） */
  const imageWatchers = new Set<(progress: ImageProgress) => void>();
  let imageProgress: ImageProgress | null = null;
  let prepared: { at: number; ok: boolean } | "running" | null = null;
  /** 組み立て中のプロジェクトのイメージ（タグごと） */
  const projectBuilds = new Map<string, Promise<ProjectImageProblem | null>>();
  /** 組み立てに失敗したプロジェクトのイメージのタグと、時刻と理由 */
  const projectFailures = new Map<string, { readonly at: number; readonly problem: ProjectImageProblem }>();
  /** 最後に読めた、主リポジトリごとのプロジェクトの Dockerfile（無ければ null） */
  const readDockerfiles = new Map<string, string | null>();
  /** 裏の見回りで用意した、プロジェクトのイメージの今のタグ。分からなければ null（片付けでプロジェクトのイメージに触れない） */
  let keptProjects: ReadonlySet<string> | null = null;
  let teams: readonly string[] = [];
  /** hook を今の版に入れ替えたセッションと、置いた写しの SHA-256。入れ替えているか、写しを確かめている間は null */
  const refreshed = new Map<string, string | null>();
  /** コンテナに置いた共有文書の置き場（JSON）。置かないと決めて消したら空の文字列 */
  const documentPlaces = new Map<string, string>();
  /** コンテナに置いた短いセッション ID の一覧（JSON）。置かないと決めて消したら空の文字列 */
  const numberLists = new Map<string, string>();
  /** 最後に受け取った、セッションごとのプロジェクトの設定の写し（JSON） */
  const receivedProjects = new Map<string, string>();
  /** コンテナに置いた設定の写し（JSON）。置かないと決めて消したら空の文字列 */
  const placedProjects = new Map<string, string>();
  /** セッションに渡したシークレットを伏せる関数。nd ランタイムを起こし直した後は、コンテナの中の置き場から読み直す */
  const masks = new Map<string, Mask>();
  /** 伏せる値。後から渡した組を置くときは前の値も残す（既に始まったシェルが前の値を出しうる）。始め直すと今の組だけにする */
  const maskValues = new Map<string, readonly string[]>();
  const setMask = (sessionId: string, values: readonly string[]): void => {
    maskValues.set(sessionId, values);
    masks.set(sessionId, maskOf(values));
  };
  /** 後から渡す組で、最後に置き始めた版（セッションごと）。置けても置けなくても、版が上がるまで打ち直さない（置けた知らせは届くまで送り直す） */
  const givingSecrets = new Map<string, number>();
  /** サイドカーのメモリの上限を今の値に合わせたセッション */
  const memoryFitted = new Set<string>();
  /** 最後に数えた、サイドカーのメモリ不足の強制終了の数 */
  const memoryKills = new Map<string, number>();
  let checkingSidecars = false;
  /** バトラーの立て直しを打っている途中のセッション */
  const keepingButlers = new Set<string>();
  /** セッションごとの、バトラーの立て直しが続けて失敗した数 */
  const butlerFailures = new Map<string, number>();
  /** 待機モードにいるセッションの、入った時刻（null は入っていない）。手順の出力で確かめたセッションだけを持つ */
  const standbys = new Map<string, string | null>();
  /** 待機モードに入れるか戻す手順を打っている途中のセッション */
  const standingBy = new Set<string>();
  /** 戻すことを頼まれ、まだ戻せていないセッションと、続けて失敗した数 */
  const wakes = new Map<string, number>();

  const keyOf = (i: { session_id: string; generation: number }): string => `${i.session_id}#${i.generation}`;

  /** `docker` を打つ。呼べなければ docker_unavailable。`input` は標準入力 */
  const run = async (args: readonly string[], timeoutMs = SHORT_MS, idleMs?: number, onOutput?: (text: string) => void, input?: string): Promise<CommandResult> => {
    try {
      return await docker(args, { timeoutMs, ...(idleMs === undefined ? {} : { idleMs }), ...(signal === undefined ? {} : { signal }), ...(onOutput === undefined ? {} : { onOutput }), ...(input === undefined ? {} : { input }) });
    } catch (error) {
      if (signal?.aborted === true) throw new Superseded();
      if (isErrno(error, "ENOENT")) throw new SessionFailure("docker_unavailable", "docker のコマンドがありません");
      if (isErrno(error, "EIDLE")) throw new Stalled();
      // 予備タンクを確かめる前なので、コンテナを起こさなかった（storage-recovery.ts）
      if (isErrno(error, "STORAGE_RESERVING")) throw new SessionFailure("storage_reserving", "");
      // 時間切れ。途中までの結果は分からないので、失敗として返す
      return { code: 124, stdout: "", stderr: error instanceof Error ? error.message : "" };
    }
  };
  const must = async (code: SessionProblemCode, args: readonly string[], timeoutMs?: number, idleMs?: number, onOutput?: (text: string) => void): Promise<CommandResult> => {
    const result = await run(args, timeoutMs, idleMs, onOutput);
    if (result.code !== 0) throw new SessionFailure(code, textOf(result));
    return result;
  };
  /** コンテナを作るか、一時のコンテナを動かす。引数の守りを必ず通す */
  const launch = async (args: readonly string[], timeoutMs?: number): Promise<CommandResult> => {
    refuseUnsafeArgs(args);
    return await run(args, timeoutMs);
  };
  /** session.sh の手順。失敗の種類は終了コードから引く */
  const script = async (result: CommandResult, otherwise: SessionProblemCode): Promise<string> => {
    if (result.code !== 0) throw new SessionFailure(EXIT_CODES[result.code] ?? otherwise, textOf(result));
    return result.stdout;
  };

  const version = async (): Promise<"ready" | "docker_unavailable" | "docker_too_old"> => {
    const result = await run(["version", "--format", "{{.Server.Version}}"]).catch(() => null);
    if (result === null || result.code !== 0) return "docker_unavailable";
    return Number.parseInt(result.stdout, 10) >= DOCKER_MIN_MAJOR ? "ready" : "docker_too_old";
  };

  // ---- ラベル（自分の作ったものだけに触れる） ----

  const labels = (sessionId: string, role: string): string[] => ["--label", `${LABEL}.machine=${machineId}`, "--label", `${SESSION_LABEL}=${sessionId}`, "--label", `${LABEL}.role=${role}`];

  const missing = (result: CommandResult): boolean => /no such (?:object|container|volume)/i.test(result.stderr);

  /** 同じ名前のものが無ければ null。自分のラベルが付いていなければ、触れずに失敗にする */
  const inspect = async (kind: "container" | "volume", name: string, sessionId: string): Promise<Record<string, unknown> | null> => {
    const result = await run([kind, "inspect", name]);
    if (result.code !== 0) {
      if (missing(result)) return null;
      throw new SessionFailure("docker_unavailable", textOf(result));
    }
    const found = (JSON.parse(result.stdout) as Record<string, unknown>[])[0] ?? {};
    const own = ((kind === "container" ? (found["Config"] as Record<string, unknown> | undefined)?.["Labels"] : found["Labels"]) ?? {}) as Record<string, string>;
    if (own[`${LABEL}.machine`] !== machineId || own[`${LABEL}.session`] !== sessionId) throw new SessionFailure("name_taken", `${name} は、このセッションが作ったものではありません`);
    return found;
  };
  const inspectContainer = async (name: string, sessionId: string): Promise<Inspected | null> => {
    const found = await inspect("container", name, sessionId);
    const labels = (found?.["Config"] as { Labels?: Record<string, string> } | undefined)?.Labels;
    return found === null ? null : { memory: Number((found["HostConfig"] as { Memory?: number } | undefined)?.Memory ?? 0), running: (found["State"] as { Running?: boolean } | undefined)?.Running === true, image: String(found["Image"] ?? ""), secrets: hasSecretsTmpfs(found["HostConfig"] as Parameters<typeof hasSecretsTmpfs>[0]), consult: labels?.[CONSULT_REPO_LABEL] !== undefined, mission: labels?.[CONSULT_BRANCH_LABEL] === missionBranch(sessionId), github: ((found["Mounts"] ?? []) as readonly { Destination?: string }[]).some((m) => m.Destination === GITHUB_LOGIN_DIR), asks: (found["Config"] as { Env?: readonly string[] | null } | undefined)?.Env?.includes(ASK_SCREEN_ENV) === true, dockerfile: labels?.[PROJECT_DOCKERFILE_LABEL] ?? PROJECT_DOCKERFILE_NONE, dockerConfig: labels?.[SIDECAR_DOCKER_CONFIG_LABEL] ?? null };
  };
  const ensureVolume = async (name: string, sessionId: string): Promise<void> => {
    if ((await inspect("volume", name, sessionId)) === null) await must("container_failed", ["volume", "create", ...labels(sessionId, "volume"), name]);
  };

  // ---- イメージ ----

  const progress = (next: ImageProgress): void => {
    imageProgress = next;
    for (const watcher of imageWatchers) watcher(next);
  };
  /**
   * 1 つの Dockerfile を組み立てる。出力が止まれば、子のプロセスまで止めて 1 回だけ始め直し、それでも止まるか `timeoutMs` を過ぎれば理由を添えて失敗にする。
   * `steps` があれば、出力の段の番号に `offset`（前に組み立てた Dockerfile の段の数）を足して、進み具合を知らせる。戻る向きには知らせない。`input` は標準入力で渡す Dockerfile
   */
  const build = async (args: readonly string[], steps?: { readonly offset: number; readonly total: number }, input?: string, timeoutMs = LONG_MS): Promise<void> => {
    let tail = "";
    const onOutput = (text: string): void => {
      tail = `${tail}${text}`.slice(-4_000);
      const step = buildStepIn(tail);
      if (step === null || steps === undefined) return;
      const { offset, total } = steps;
      const at = Math.min(total, offset + Math.max(0, step - 1));
      if (at > (imageProgress?.step ?? 0)) progress({ step: at, total });
    };
    for (let tries = 0; ; tries += 1) {
      try {
        const result = await run(["build", ...args], timeoutMs, BUILD_STALL_MS, onOutput, input);
        // 124 は、run が時間切れに付ける終了コード
        if (result.code === 124) throw new BuildTimedOut("image_failed", `イメージの組み立てが ${Math.ceil(timeoutMs / 60_000)} 分で終わらなかったので止めました`);
        if (result.code !== 0) throw new SessionFailure("image_failed", textOf(result));
        return;
      } catch (error) {
        if (!(error instanceof Stalled)) throw error;
        if (tries >= BUILD_RETRIES) throw new BuildTimedOut("image_failed", `イメージの組み立てが ${BUILD_STALL_MS / 1000} 秒進まなかったので、${BUILD_RETRIES + 1} 回止めました`);
        deps.onProblem("image_build_stalled");
      }
    }
  };
  /** 組み立てが PC の Docker に残したビルドキャッシュを消す。消せなくても、組み立てたイメージは使えるので、理由だけを残して進める */
  const dropBuildCache = async (): Promise<void> => {
    const dropped = await dropOwnBuildCache(run).catch(() => false);
    if (!dropped && signal?.aborted !== true) deps.onProblem("build_cache_not_dropped");
  };
  const present = async (tag: string): Promise<boolean> => (await run(["image", "inspect", tag])).code === 0;
  /** イメージを組み立てた時刻（ミリ秒）。無いか読めなければ null */
  const created = async (tag: string): Promise<number | null> => {
    const result = await run(["image", "inspect", "--format", "{{.Created}}", tag]);
    const at = result.code === 0 ? Date.parse(result.stdout.trim()) : Number.NaN;
    return Number.isNaN(at) ? null : at;
  };
  /**
   * 反映のパイプラインが置いたイメージを、ダイジェストで固定して取り、層のタグを付ける（session-images.md の「置き場から取る」）。
   * 置き場が無い・中身の要約値が今の層と違う・取れない・取ったもののダイジェストが違うときは偽を返し、呼ぶ側が組み立てに戻る
   */
  const pullPublished = async (session: string): Promise<boolean> => {
    const published = deps.published === undefined ? PUBLISHED_SESSION_IMAGE : deps.published;
    if (published === null) return false;
    const found = parsePublishedImage(published);
    if (found === null || found.tag !== contentTag(session)) {
      deps.onProblem("session_image_not_published");
      return false;
    }
    const ref = `${found.repository}@${found.digest}`;
    progress({ step: null, total: null });
    try {
      if ((await run(["pull", ref], LONG_MS)).code !== 0) {
        deps.onProblem("session_image_pull_failed");
        return false;
      }
      const digests = await run(["image", "inspect", "--format", "{{json .RepoDigests}}", ref]);
      const listed = digests.code === 0 ? (JSON.parse(digests.stdout || "[]") as unknown) : [];
      if (!Array.isArray(listed) || !listed.includes(ref)) {
        deps.onProblem("session_image_digest_mismatch");
        await run(["rmi", ref]);
        return false;
      }
      if ((await run(["tag", ref, session])).code !== 0) {
        deps.onProblem("session_image_pull_failed");
        return false;
      }
      // ダイジェストの名前だけを外す。イメージは層のタグで残る
      await run(["rmi", ref]);
      return true;
    } catch (error) {
      if (error instanceof Superseded) throw error;
      deps.onProblem("session_image_pull_failed");
      return false;
    }
  };
  const buildImage = async (): Promise<string> => {
    const files = deps.files ?? (await readSessionFiles());
    const tags = sessionImageTags(files);
    if (await present(tags.session)) return tags.session;
    if (await pullPublished(tags.session)) return tags.session;
    const context = join(deps.dir, IMAGE_DIR);
    await writeImageContext(context, files);
    try {
      const base = !(await present(tags.base));
      const offset = base ? buildSteps(files["base.Dockerfile"]) : 0;
      const total = offset + buildSteps(files.Dockerfile);
      progress({ step: 0, total });
      const args = sessionBuildArgs(context, tags);
      if (base) await build(args.base, { offset: 0, total });
      await build(args.session, { offset, total });
    } finally {
      await rm(context, { recursive: true, force: true });
      await dropBuildCache();
    }
    return tags.session;
  };
  /**
   * 組み立ててから IMAGE_MAX_AGE_MS が過ぎたセッションのイメージを、土台から最新で組み立て直し、同じタグに付け替える（session-images.md の「古くならないようにする」）。
   * 組み立てる間も、始めるセッションは今のイメージを使う。前のイメージは、使うコンテナが無くなってから片付ける
   */
  const refreshImage = async (): Promise<void> => {
    const files = deps.files ?? (await readSessionFiles());
    const tags = sessionImageTags(files);
    const made = await created(tags.session);
    if (made === null || now() - made < IMAGE_MAX_AGE_MS) return;
    const context = join(deps.dir, `${IMAGE_DIR}-refresh`);
    await writeImageContext(context, files);
    try {
      const args = sessionBuildArgs(context, tags);
      await build(args.base);
      await build(args.session);
    } finally {
      await rm(context, { recursive: true, force: true });
      await dropBuildCache();
    }
  };
  /** 同時に始めた 2 つのセッションが、同じイメージを 2 回組み立てない */
  const ensureImage = async (onImage?: (progress: ImageProgress) => void): Promise<string> => {
    image ??= buildImage().finally(() => {
      image = null;
      imageProgress = null;
    });
    if (onImage === undefined) return await image;
    // 組み立ての途中から待ち始めたら、今の進み具合をすぐ渡す
    if (imageProgress !== null) onImage(imageProgress);
    imageWatchers.add(onImage);
    try {
      return await image;
    } finally {
      imageWatchers.delete(onImage);
    }
  };

  // ---- プロジェクトのイメージ（project-images.md の「プロジェクトのイメージ」） ----

  /**
   * 主リポジトリ `repository` の宛て先のブランチの .ndf/session.Dockerfile を、GitHub のログインだけを渡した一時のコンテナで読む。
   * 読めたら覚え、無ければ dockerfile は null。読めなければ null
   */
  const readProjectDockerfile = async (repository: string, auth: string, common: string): Promise<{ readonly dockerfile: string | null } | null> => {
    const result = await launch(oneOff(common, ["--cap-drop", "ALL", ...authMounts(auth, ["gh"])], ["project-dockerfile", repository]), START_MS);
    let answer: unknown = null;
    try {
      answer = result.code === 0 ? JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") : null;
    } catch {
      // 形の違う答えは、読めなかったものとする
    }
    const parsed = projectDockerfileAnswer.safeParse(answer);
    if (!parsed.success) return null;
    const { commit, dockerfile } = parsed.data;
    readDockerfiles.set(repository, dockerfile);
    if (dockerfile !== null) deps.onProjectDockerfile?.({ repository, commit, digest: projectDockerfileDigest(dockerfile) });
    return { dockerfile };
  };
  const projectTagOf = async (common: string, dockerfile: string): Promise<string> => {
    const id = (await must("image_failed", ["image", "inspect", "--format", "{{.Id}}", common])).stdout.trim();
    return projectImageTag(id, dockerfile, deps.files ?? (await readSessionFiles()));
  };
  /** 組み立ての失敗の理由。出力の末尾の行を、1 行ずつ伏せ字に通してから送る（秘密の形に当たった行だけを伏せ、ほかの行は読めるようにする） */
  const buildProblem = (error: unknown): ProjectImageProblem => {
    const text = error instanceof SessionFailure ? error.text : "";
    const masked = maskLines(text.split("\n").slice(-PROJECT_BUILD_TAIL_LINES).join("\n"));
    return { code: error instanceof BuildTimedOut ? "timed_out" : "build_failed", text: masked.slice(-SESSION_PROBLEM_TEXT_MAX) };
  };
  /**
   * プロジェクトのイメージ `tag` を 2 回に分けて組み立て、起動を確かめる。上限の時間は 2 回を合わせて数える。
   * 1 回目のイメージは、仕上げの段を重ねた後に名前を外す（片付けがラベルで選んで ID で消す）。できなければ理由を返す
   */
  const buildProject = async (tag: string, common: string, dockerfile: string): Promise<ProjectImageProblem | null> => {
    const files = deps.files ?? (await readSessionFiles());
    const stage = `${tag}-project`;
    const context = join(deps.dir, `${IMAGE_DIR}-${contentTag(tag)}`);
    const args = projectBuildArgs(context, common, stage, tag);
    const started = now();
    let problem: ProjectImageProblem | null = null;
    try {
      await build(args.project, undefined, dockerfile);
      await writeImageContext(context, files);
      await build(args.finish, undefined, undefined, Math.max(1, LONG_MS - (now() - started)));
      const checked = await launch(["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", tag, "sh", "-c", PROJECT_IMAGE_CHECK], START_MS);
      if (checked.code !== 0) {
        problem = { code: "check_failed", text: maskLines(textOf(checked)) };
        await run(["rmi", tag]);
      }
    } catch (error) {
      if (error instanceof Superseded) throw error;
      problem = buildProblem(error);
    } finally {
      await rm(context, { recursive: true, force: true });
      await run(["rmi", stage]).catch(() => undefined);
      await dropBuildCache();
    }
    if (problem !== null) projectFailures.set(tag, { at: now(), problem });
    return problem;
  };
  /**
   * プロジェクトのイメージ `tag` を用意する。あれば使い、同じタグの組み立ては 1 つにまとめる。失敗したタグは、PREPARE_RETRY_MS の間は組み立て直さず、同じ理由を返す
   */
  const ensureProjectImage = async (tag: string, common: string, dockerfile: string): Promise<ProjectImageProblem | null> => {
    if (await present(tag)) return null;
    const failed = projectFailures.get(tag);
    if (failed !== undefined && now() - failed.at < PREPARE_RETRY_MS) return failed.problem;
    let building = projectBuilds.get(tag);
    if (building === undefined) {
      building = buildProject(tag, common, dockerfile).finally(() => projectBuilds.delete(tag));
      projectBuilds.set(tag, building);
    }
    return await building;
  };
  /**
   * 主リポジトリ `repository` のセッションに使うイメージを選ぶ。Dockerfile が無ければ共通のイメージ `common`。
   * 読めなければ、前に読んだ Dockerfile のイメージが PC にあればそれを使う。用意できなければ共通のイメージにし、理由を添える
   */
  const projectImageOf = async (repository: string, auth: string, common: string): Promise<ProjectChoice> => {
    const fallback: ProjectChoice = { image: common, dockerfile: PROJECT_DOCKERFILE_NONE };
    const unreadable: ProjectChoice = { ...fallback, problem: { code: "unreadable", text: "" } };
    const read = await readProjectDockerfile(repository, auth, common);
    // 読めなければ、前に読んだもの。前にも読めていなければ、あるかどうかも分からない
    const dockerfile = read === null ? readDockerfiles.get(repository) : read.dockerfile;
    if (dockerfile === undefined) return unreadable;
    if (dockerfile === null) return fallback;
    const violations = sessionDockerfileViolations(dockerfile);
    if (violations.length > 0) return { ...fallback, problem: { code: "invalid", text: violations.map(({ line, rule }) => `${line}: ${rule}`).join("\n") } };
    const tag = await projectTagOf(common, dockerfile);
    const chosen: ProjectChoice = { image: tag, dockerfile: projectDockerfileDigest(dockerfile) };
    if (read === null) return (await present(tag)) ? chosen : unreadable;
    const problem = await ensureProjectImage(tag, common, dockerfile);
    return problem === null ? chosen : { ...fallback, problem };
  };
  /**
   * この PC にセッション（停止中を含む）のあるプロジェクトのイメージを、裏で先に用意する。今のタグを覚え、片付けで残す。
   * どれかの Dockerfile を読めなければ、今のタグが分からないので、片付けでプロジェクトのイメージに触れない（null）
   */
  const prepareProjects = async (): Promise<void> => {
    const listed = await must("image_failed", ["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--format", `{{.Label "${REPOSITORY_LABEL}"}}`]);
    const repositories = [...new Set(listed.stdout.split("\n").map((r) => r.trim()).filter((r) => r !== ""))];
    const common = await ensureImage();
    const auth = sessionNames("", machineId).auth;
    // 認証ボリュームは、セッションを始めるときに作る。無ければ読めないので、片付けではプロジェクトのイメージに触れない（マウントで、ラベルの無いボリュームを作らない）
    if (repositories.length > 0 && (await inspect("volume", auth, "shared")) === null) {
      keptProjects = null;
      return;
    }
    const kept = new Set<string>();
    let known = true;
    for (const repository of repositories) {
      const chosen = await projectImageOf(repository, auth, common);
      if (chosen.problem?.code === "unreadable") known = false;
      if (chosen.image !== common) kept.add(chosen.image);
    }
    keptProjects = known ? kept : null;
  };

  /**
   * 前の版のイメージを片付ける（session-images.md の「イメージ」）。消すのは、nd ランタイムの付けた名前（`nd-session` と `nd-session-base`）のタグだけで、
   * 今の版のタグと、停止中を含むどれかのコンテナが使っているイメージのタグは残す。タグで消すので、ほかの名前の付いた同じイメージには触れない
   */
  const pruneImages = async (): Promise<void> => {
    const current = sessionImageTags(deps.files ?? (await readSessionFiles()));
    const projects = keptProjects;
    const names = projects === null ? OWN_IMAGES : [...OWN_IMAGES, PROJECT_IMAGE_NAME];
    const listed = await must("image_failed", ["image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}", ...names.flatMap((name) => ["--filter", `reference=${name}`])]);
    const ids = (await must("image_failed", ["ps", "--all", "--no-trunc", "--quiet"])).stdout.split("\n").filter((id) => id !== "");
    const used = new Set(ids.length === 0 ? [] : (await must("image_failed", ["container", "inspect", "--format", "{{.Image}}", ...ids])).stdout.split("\n"));
    const old = listed.stdout.split("\n").flatMap((line) => {
      const [tag = "", id = ""] = line.split(" ");
      const name = tag.slice(0, tag.lastIndexOf(":"));
      const mine = names.includes(name) && !tag.endsWith(":<none>");
      const kept = tag === current.base || tag === current.session || projects?.has(tag) === true || used.has(id);
      return mine && !kept ? [tag] : [];
    });
    if (old.length > 0) await must("image_failed", ["rmi", ...old]);
    // 組み立て直して名前の外れた前のイメージ。使うコンテナが残っているものは Docker が断るので、そのまま残す（ID で消すが、--force は付けない）
    const dangling = await must("image_failed", ["image", "ls", "--no-trunc", "--quiet", "--filter", "dangling=true", "--filter", `label=${SESSION_IMAGE_LABEL}`]);
    const unnamed = [...new Set(dangling.stdout.split("\n").filter((id) => id !== ""))];
    if (unnamed.length > 0) await run(["rmi", ...unnamed]);
  };

  // ---- 動いているコンテナの hook ----

  const refreshHook = async (sessionId: string): Promise<void> => {
    refreshed.set(sessionId, null);
    try {
      const runtime = await readFile(deps.bundlePath);
      const { container } = sessionNames(sessionId, machineId);
      const result = await docker(["exec", "--interactive", container, "sh", "-c", REPLACE_HOOK, "sh", HOOK_RUNTIME, String(runtime.length)], { input: runtime.toString("utf8"), timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) });
      if (result.code === 0) {
        settleHook(sessionId, createHash("sha256").update(runtime).digest("hex"));
        return;
      }
    } catch {
      // 下で、次の機会に試し直す
    }
    refreshed.delete(sessionId);
    if (signal?.aborted !== true) deps.onProblem("session_hook_not_refreshed");
  };

  /** 置いた写しの SHA-256 を覚える。待つ間にセッションが止まって印が消えていれば、消えたままにする */
  const settleHook = (sessionId: string, placed: string): void => {
    if (refreshed.has(sessionId)) refreshed.set(sessionId, placed);
  };

  /**
   * 写しの中身が、置いたもの（SHA-256 が `placed`）ともイメージの版とも違えば、記録に残して置き直す（#2104）。
   * イメージの版は、会話を起動する手順が写しにするので正しい。写しが無いか読めなければ、次の見回りに任せる
   */
  const keepHook = async (sessionId: string, placed: string): Promise<void> => {
    refreshed.set(sessionId, null);
    const result = await run(["exec", sessionNames(sessionId, machineId).container, "sha256sum", HOOK_RUNTIME, IMAGE_RUNTIME], SHORT_MS).catch(() => null);
    const digestOf = (path: string) => result?.stdout.split("\n").find((line) => line.endsWith(`  ${path}`))?.split(" ")[0];
    const copy = digestOf(HOOK_RUNTIME);
    if (copy === undefined || copy === placed || copy === digestOf(IMAGE_RUNTIME)) {
      settleHook(sessionId, placed);
      return;
    }
    deps.onProblem("session_hook_broken");
    await refreshHook(sessionId);
  };

  // ---- バトラー ----

  const keepButler = async (sessionId: string): Promise<void> => {
    keepingButlers.add(sessionId);
    // 始める・止める途中の手順と重ねない
    await (tails.get(sessionId) ?? Promise.resolve()).catch(() => undefined);
    const result = await run(["exec", sessionNames(sessionId, machineId).container, ...SCRIPT, "butler"], START_MS).catch(() => null);
    keepingButlers.delete(sessionId);
    if (result?.code === 0) {
      butlerFailures.delete(sessionId);
      // 待機モードの印のあるセッションでは、立て直さずに入った時刻を出す
      if (!standingBy.has(sessionId)) standbys.set(sessionId, standbyAtOf(result.stdout));
      return;
    }
    if (signal?.aborted === true) return;
    const failures = (butlerFailures.get(sessionId) ?? 0) + 1;
    butlerFailures.set(sessionId, failures);
    if (failures === BUTLER_FAILURES_TO_REPORT) deps.onProblem("session_butler_not_started");
  };

  // ---- 待機モード ----

  const enterStandby = async (sessionId: string): Promise<void> => {
    standingBy.add(sessionId);
    try {
      // 始める・止める途中の手順と重ねない
      await (tails.get(sessionId) ?? Promise.resolve()).catch(() => undefined);
      const result = await run(["exec", sessionNames(sessionId, machineId).container, ...SCRIPT, "standby"], STANDBY_MS).catch(() => null);
      const at = result?.code === 0 ? standbyAtOf(result.stdout) : null;
      if (at !== null) {
        standbys.set(sessionId, at);
        deps.onReport();
      } else if (result?.code !== 0 && result?.code !== 3 && signal?.aborted !== true) deps.onProblem("session_standby_not_entered");
    } finally {
      standingBy.delete(sessionId);
    }
    // 入れる途中に人が文を送っていれば、続けて戻す
    if (wakes.has(sessionId)) await wakeUp(sessionId);
  };

  const wakeUp = async (sessionId: string): Promise<void> => {
    standingBy.add(sessionId);
    const result = await run(["exec", sessionNames(sessionId, machineId).container, ...SCRIPT, "wake"], START_MS).catch(() => null);
    standingBy.delete(sessionId);
    if (result?.code === 0) {
      wakes.delete(sessionId);
      standbys.set(sessionId, null);
      deps.onReport();
      return;
    }
    if (signal?.aborted === true) return;
    const failures = (wakes.get(sessionId) ?? 0) + 1;
    wakes.set(sessionId, failures);
    if (failures === WAKE_FAILURES_TO_REPORT) deps.onProblem("session_standby_not_woken");
  };

  // ---- 共有文書の置き場 ----

  const placeDocument = async (sessionId: string, place: string): Promise<void> => {
    documentPlaces.set(sessionId, place);
    const { container } = sessionNames(sessionId, machineId);
    const command = place === "" ? ["rm", "-f", DOCUMENT_PLACE_FILE, DOCUMENT_ENTRY] : ["sh", ...placeDocumentsArgs(DOCUMENT_PLACE_FILE, place, DOCUMENT_ENTRY_TEXT)];
    const done = await docker(["exec", "--interactive", "--user", "0", container, ...command], { input: place, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).then((result) => result.code === 0, () => false);
    if (done) return;
    // 待つ間に新しい置き場を置き始めていれば、その結果に任せる
    if (documentPlaces.get(sessionId) === place) documentPlaces.delete(sessionId);
    if (signal?.aborted !== true) deps.onProblem("session_documents_not_placed");
  };

  // ---- 短いセッション ID の一覧 ----

  /**
   * `user` で、コンテナの中のファイルを `text` にする。空の文字列なら消す。置けたら真。
   * セッションのコンテナは `--cap-drop ALL` で動くので、0 番でも能力が無く、root の持つ場所にしか書けない。セッションの利用者の持つ場所（作業場所）は、その利用者で書く（#1886）
   */
  const writeFileAs = async (user: string, container: string, path: string, text: string): Promise<CommandResult | null> => {
    const command = text === "" ? ["rm", "-f", path] : ["sh", "-c", receiveFile("644"), "sh", path, String(Buffer.byteLength(text))];
    return await docker(["exec", "--interactive", "--user", user, container, ...command], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  };

  /** root で、コンテナの中の読むだけのファイル（root の持つ場所にあるもの）を `text` にする。空の文字列なら消す。置けたら真 */
  const writeRootFile = async (container: string, path: string, text: string): Promise<boolean> => (await writeFileAs("0", container, path, text))?.code === 0;

  /** root で、承認の証拠の置き場にファイルを置く。置き場も root のものにするので、中の利用者は書くことも、消すことも、置き場ごと差し替えることもできない */
  const writeApprovalFile = async (container: string, name: string, text: string): Promise<boolean> => {
    const command = ["sh", "-c", RECEIVE_APPROVAL_FILE, "sh", `${APPROVAL_EVIDENCE_DIR}/${name}`, String(Buffer.byteLength(text))];
    return (await docker(["exec", "--interactive", "--user", "0", container, ...command], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null))?.code === 0;
  };

  const placeNumbers = async (sessionId: string, text: string): Promise<void> => {
    numberLists.set(sessionId, text);
    const { container } = sessionNames(sessionId, machineId);
    const done = await writeRootFile(container, SESSION_NUMBERS_FILE, text);
    if (done) return;
    // 待つ間に新しい一覧を置き始めていれば、その結果に任せる
    if (numberLists.get(sessionId) === text) numberLists.delete(sessionId);
    if (signal?.aborted !== true) deps.onProblem("session_numbers_not_placed");
  };

  // ---- プロジェクトの設定の写し ----

  /** 写しを置く。`sync` なら、置いた後に session.sh の `project` で、増えたサブリポジトリの取得と計画へ加えることを済ませる。置けたら真 */
  const placeProject = async (sessionId: string, text: string, sync: boolean): Promise<boolean> => {
    placedProjects.set(sessionId, text);
    const { container } = sessionNames(sessionId, machineId);
    if (!(await writeRootFile(container, SESSION_PROJECT_FILE, text))) {
      // 待つ間に新しい写しを置き始めていれば、その結果に任せる
      if (placedProjects.get(sessionId) === text) placedProjects.delete(sessionId);
      if (signal?.aborted !== true) deps.onProblem("session_project_not_placed");
      return false;
    }
    if (!sync || text === "") return true;
    const synced = await run(["exec", container, ...SCRIPT, "project"], LONG_MS).catch(() => null);
    if (synced?.code !== 0 && signal?.aborted !== true) deps.onProblem("session_project_not_synced");
    return true;
  };

  // ---- コンテナの中の手順・tmux の設定・NDF ----

  /** root のファイルを今の版に置き換える。できなければ、記録に残して、今あるもので続ける */
  const refreshFile = async (container: string, path: string, text: string, problem: string): Promise<void> => {
    const done = await docker(["exec", "--interactive", "--user", "0", container, "sh", "-c", receiveFile("644"), "sh", path, String(Buffer.byteLength(text))], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).then((result) => result.code === 0, () => false);
    if (signal?.aborted === true) throw new Superseded();
    if (!done) deps.onProblem(problem);
  };

  /** Claude Code の起動の前に、tmux の設定と、hook の元になる nd ランタイムを今の版にする。前のイメージから作ったコンテナにも、再開で届く */
  const refreshFiles = async (container: string): Promise<void> => {
    await refreshFile(container, TMUX_CONF, (deps.files ?? (await readSessionFiles()))["tmux.conf"], "session_tmux_conf_not_refreshed");
    // 前の版のままだと、会話の始まりを前の版の hook が受け、その版の知らないこと（続きの会話のつなぎなど）が抜ける。
    // イメージは配布物を持たない（版をまたいで同じイメージを使う）ので、ここで置いたものを session.sh の start が使う
    await refreshFile(container, IMAGE_RUNTIME, await readFile(deps.bundlePath, "utf8"), "session_hook_not_refreshed");
  };

  /** コンテナの中の手順を今の版にする。手順と、`ndf`・`nd-approvals`・`claude` の入口は root のもので、会話の利用者（node）には書けないままにする */
  const replaceScript = async (container: string): Promise<CommandResult> => {
    const text = (deps.files ?? (await readSessionFiles()))["session.sh"];
    return await docker(["exec", "--interactive", "--user", "0", container, "sh", "-c", REPLACE_SCRIPT, "sh", SCRIPT[1], String(Buffer.byteLength(text))], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) });
  };

  /** `steps` を順に打つ。どれかが失敗したら、記録に `problem` を残して止め、今ある版で続ける */
  const updateSteps = async (steps: readonly (() => Promise<CommandResult>)[], problem: string): Promise<void> => {
    for (const step of steps) {
      const done = await step().then((result) => result.code === 0, () => false);
      if (signal?.aborted === true) throw new Superseded();
      if (!done) {
        deps.onProblem(problem);
        return;
      }
    }
  };

  /** コンテナの中の手順と NDF を新しい版にする。前のイメージから作ったコンテナも、再開で今の手順になる。できなければ、今ある版で続ける */
  const updateNdf = async (container: string): Promise<void> => {
    await updateSteps([async () => await replaceScript(container), async () => await run(["exec", container, ...SCRIPT, "update-ndf"], NDF_UPDATE_MS)], "session_ndf_not_updated");
  };

  /** CLI を用意する手順（clis.sh）の今の版を、コンテナへ置く。前のイメージから作ったコンテナにも、今の手順を置いて打つ */
  const placeClisScript = async (container: string): Promise<CommandResult> => {
    const text = (deps.files ?? (await readSessionFiles()))["clis.sh"];
    return await docker(["exec", "--interactive", "--user", "0", container, "sh", "-c", receiveFile("644"), "sh", CLIS_SCRIPT, String(Buffer.byteLength(text))], { input: text, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) });
  };

  /**
   * Claude Code・Codex の CLI を、配布元の最新の版にする（session-images.md の「AI の CLI を最新にする」）。Kiro は取らない（使うときに Kiro の入口が入れる）。
   * clouds は、渡すシークレットとクラウドの証明に要るクラウドの CLI で、コンテナに無ければ入れる（secrets.md の「クラウドの CLI」）。
   * 最新にできなかったか入れられなかった CLI は前のまま残るので、記録に残して、今ある版で始める
   */
  const updateClis = async (container: string, clouds: readonly SessionCli[]): Promise<void> => {
    await updateSteps([async () => await placeClisScript(container), async () => await run(["exec", "--user", "0", container, "bash", CLIS_SCRIPT, ...(clouds.length === 0 ? [] : ["claude", "codex", ...clouds])], CLI_UPDATE_MS)], "session_cli_not_updated");
  };

  /**
   * 動いているコンテナへ、後から渡す組を使うのに要るクラウドの CLI を入れる。コンテナは作り直さず、会話も止めない。
   * 入っていれば clis.sh が何もしない。入れられなかった CLI を返す
   */
  const ensureCloudClis = async (container: string, clouds: readonly SessionCli[]): Promise<SessionCli[]> => {
    if (clouds.length === 0) return [];
    const placed = await placeClisScript(container).then((result) => result.code === 0, () => false);
    const missing: SessionCli[] = [];
    for (const cli of clouds) {
      const done = placed && (await run(["exec", "--user", "0", container, "bash", CLIS_SCRIPT, cli], CLI_UPDATE_MS).then((result) => result.code === 0, () => false));
      if (!done) missing.push(cli);
    }
    return missing;
  };

  /** 動いているコンテナの hook と手順を今の版にする。会話が切り替わると、中継が起動し直す `claude` に今の案内が渡る（#1099） */
  const refreshRunning = async (sessionId: string): Promise<void> => {
    await refreshHook(sessionId);
    const done = await replaceScript(sessionNames(sessionId, machineId).container).then((result) => result.code === 0, () => false);
    if (done) return;
    refreshed.delete(sessionId);
    if (signal?.aborted !== true) deps.onProblem("session_guide_not_refreshed");
  };

  // ---- 始める・再開する ----

  type Step = (step: SessionStep) => void;
  /** running は始める前から動いていたか、keepsValues はそのコンテナが前に渡した値を持つか */
  type BroughtUp = { readonly running: boolean; readonly keepsValues: boolean };
  type Names = ReturnType<typeof sessionNames>;
  const oneOff = (tag: string, args: readonly string[], command: readonly string[]): string[] => ["run", "--rm", "--init", "--label", `${LABEL}.machine=${machineId}`, "--security-opt", "no-new-privileges", ...args, tag, ...SCRIPT, ...command];

  /** 用意のできているイメージのタグ。まだ無ければ null（組み立てない） */
  const presentImage = async (): Promise<string | null> => {
    const { session } = sessionImageTags(deps.files ?? (await readSessionFiles()));
    return (await run(["image", "inspect", session])).code === 0 ? session : null;
  };

  /** 認証の一時のコンテナの前に、イメージと認証ボリュームと中の置き場を用意する。`build` が偽で、イメージがまだ無ければ null */
  const prepareAuth = async (build: boolean, onImage?: (progress: ImageProgress) => void): Promise<{ tag: string; auth: string } | null> => {
    if ((await version()) !== "ready") throw new SessionFailure("docker_unavailable", "");
    if (!build && (await presentImage()) === null) return null;
    const tag = await ensureImage(onImage);
    const auth = sessionNames("", machineId).auth;
    if ((await inspect("volume", auth, "shared")) === null) await must("container_failed", ["volume", "create", ...labels("shared", "auth"), auth]);
    await script(await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(auth, "/auth")], ["auth-init"])), "container_failed");
    return { tag, auth };
  };

  /** 公開のイメージ `image` の最新を取り、手元のイメージの ID を返す。取れなければ記録に残し、手元にあるもので続ける。手元にも無ければ null */
  const pullLatest = async (image: string, problem: string): Promise<string | null> => {
    if ((await run(["pull", image], LONG_MS)).code !== 0) deps.onProblem(problem);
    const id = await run(["image", "inspect", "--format", "{{.Id}}", image]);
    return id.code === 0 && id.stdout.trim() !== "" ? id.stdout.trim() : null;
  };

  /** 収集コンテナを用意する。nd ランタイムが作った収集コンテナが、取った最新と違うイメージなら作り直す（収集は、置いた配布物が消えても置き直す） */
  const ensureCollector = async (): Promise<void> => {
    if (deps.collectorReplaced?.() === true) return;
    const { collectorName: name } = deps;
    const latest = await pullLatest(COLLECTOR_IMAGE, "collector_image_not_pulled");
    const state = await run(["container", "inspect", "--format", "{{.State.Running}} {{.Image}} {{.Config.Image}}", name]);
    if (state.code === 0) {
      const [running, image, from] = state.stdout.trim().split(" ");
      const outdated = latest !== null && image !== undefined && image !== latest && (from === COLLECTOR_IMAGE || from === FORMER_COLLECTOR_IMAGE);
      if (!outdated) {
        if (running !== "true") await must("container_failed", ["start", name]);
        return;
      }
      await must("container_failed", ["rm", "--force", name]);
    } else if (!missing(state)) throw new SessionFailure("docker_unavailable", textOf(state));
    const made = await launch(["run", "--detach", "--name", name, "--restart", "no", "--network", "none", ...volume(RELAY_VOLUME, RELAY_ROOT), COLLECTOR_IMAGE, "sh", "-c", `chmod 1777 ${RELAY_ROOT} && mkdir -p /opt/nd-runtime && exec sleep infinity`], LONG_MS);
    if (made.code !== 0) throw new SessionFailure("container_failed", textOf(made));
  };

  /** 収集コンテナを消す。利用者が別のイメージで作ったものは残す */
  const removeCollector = async (): Promise<void> => {
    const state = await run(["container", "inspect", "--format", "{{.Config.Image}}", deps.collectorName]);
    const from = state.stdout.trim();
    if (state.code !== 0 || (from !== COLLECTOR_IMAGE && from !== FORMER_COLLECTOR_IMAGE)) return;
    if ((await run(["rm", "--force", deps.collectorName])).code !== 0) deps.onProblem("collector_not_removed");
  };

  const keepCollector = async (): Promise<void> => {
    const { collectorName: name } = deps;
    const state = await run(["container", "inspect", "--format", "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}", name]);
    const [running, policy] = state.stdout.trim().split(" ");
    // 無い・読めない答えでは何もしない（最初のセッションが作る）
    if (state.code !== 0 || (running !== "true" && running !== "false")) return;
    // 前の版が付けた `unless-stopped` を外す。予備タンクを確かめる前に、Docker と一緒に起きないようにする
    if (policy !== undefined && policy !== "" && policy !== "no" && (await run(["update", "--restart", "no", name])).code !== 0) deps.onProblem("collector_restart_not_updated");
    // 利用者が PC を休ませている間は起こさない（pc-stop.md の「自動では動き出さない」）
    if (running === "true" || (await deps.machineStopped?.()) === true) return;
    if ((await run(["start", name])).code !== 0) deps.onProblem("collector_not_started");
  };

  /** 作業場所を、サイドカーの中の 1000 番の利用者にも書けるようにする。前の版のイメージから作ったコンテナにも効くよう、今のイメージの一時のコンテナで打つ */
  const shareWork = async (tag: string, work: string, narrow: boolean): Promise<void> => {
    const shared = await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(work, WORK)], ["share", ...(narrow ? [NARROW_INNER_USER] : [])]), START_MS);
    // ACL の無いファイルシステムなど。中の 0 番の利用者では今までどおり書けるので、続ける
    if (shared.code !== 0) deps.onProblem("session_work_not_shared");
  };

  /** 今あるサイドカーのメモリの上限を、作り直さずに合わせる。Docker が使えるメモリを読めなければ変えない（上げた上限を、動いている間に 4 GB へ戻さない） */
  const fitSidecarMemory = async (sidecar: string, sessionId: string, current: number, dockerMemory: number | null): Promise<void> => {
    if (dockerMemory === null) return;
    const memory = sidecarMemory(dockerMemory);
    if (current === memory || (await run(["update", ...memoryArgs(memory), sidecar])).code === 0) memoryFitted.add(sessionId);
    else deps.onProblem("session_sidecar_memory_not_updated");
  };

  const countMemoryKills = async (sidecar: string, sessionId: string): Promise<void> => {
    const result = await run(["exec", sidecar, "cat", MEMORY_EVENTS]);
    const found = result.code === 0 ? /^oom_kill (\d+)$/m.exec(result.stdout)?.[1] : undefined;
    if (found === undefined) return;
    const total = Number(found);
    // nd ランタイムを起こし直した後の最初の回は、前に知らせた分かが分からないので、数えるだけにする
    const before = memoryKills.get(sessionId) ?? total;
    memoryKills.set(sessionId, total);
    if (total > before) deps.onOutOfMemory(sessionId, total - before, total);
  };

  const checkSidecar = async (sessionId: string): Promise<void> => {
    const { sidecar } = sessionNames(sessionId, machineId);
    if (!memoryFitted.has(sessionId)) {
      const found = await inspectContainer(sidecar, sessionId);
      if (found !== null) await fitSidecarMemory(sidecar, sessionId, found.memory, await readDockerMemory(docker, signal));
    }
    await countMemoryKills(sidecar, sessionId);
  };

  const ensureSidecar = async (names: Names, sessionId: string, narrow: boolean): Promise<void> => {
    const latest = await pullLatest(SIDECAR_IMAGE, "session_sidecar_image_not_pulled");
    let found = await inspectContainer(names.sidecar, sessionId);
    // 止まっているサイドカーが前のイメージか、ビルドキャッシュの上限の設定の前に作ったものなら、作り直す。中で取ったイメージは別のボリューム（names.images）にあるので残る
    if (found !== null && !found.running && ((latest !== null && found.image !== latest) || found.dockerConfig !== SIDECAR_DOCKER_CONFIG_VERSION)) {
      await must("container_failed", ["rm", names.sidecar]);
      found = null;
    }
    const dockerMemory = await readDockerMemory(docker, signal);
    if (found !== null) await fitSidecarMemory(names.sidecar, sessionId, found.memory, dockerMemory);
    else {
      await ensureVolume(names.images, sessionId);
      const made = await launch(
        [
          "create",
          "--name",
          names.sidecar,
          ...labels(sessionId, "docker"),
          "--label",
          `${SIDECAR_DOCKER_CONFIG_LABEL}=${SIDECAR_DOCKER_CONFIG_VERSION}`,
          // テストが localhost のポートにつなげるよう、セッションのコンテナとネットワークを共有する
          "--network",
          `container:${names.container}`,
          // 特権の無い Docker に要る緩め（サイドカーだけに掛ける）
          ...["seccomp", "apparmor", "systempaths"].flatMap((name) => ["--security-opt", `${name}=unconfined`]),
          "--device",
          "/dev/net/tun",
          // 中の cgroup は使えないので、外から全体に掛ける
          ...memoryArgs(sidecarMemory(dockerMemory)),
          ...volume(names.work, WORK),
          ...volume(names.images, "/home/rootless/.local/share/docker"),
          SIDECAR_IMAGE,
          "dockerd",
          `--host=unix://${WORK}/.nd/run/docker.sock`,
          `--config-file=${SIDECAR_DOCKER_CONFIG_PATH}`,
        ],
        LONG_MS,
      );
      if (made.code !== 0) throw new SessionFailure("container_failed", textOf(made));
    }
    if (found?.running !== true) {
      // 設定は作業場所に置くので、起こすたびに置き直す（セッションの中から変えられても、次の起動で戻る）
      // 置き場（/work/.nd/run）はセッションの利用者のものなので、その利用者で置く
      const placed = await writeFileAs(SESSION_USER, names.container, SIDECAR_DOCKER_CONFIG_PATH, SIDECAR_DOCKER_CONFIG);
      if (placed?.code !== 0) throw new SessionFailure("container_failed", placed === null ? "" : textOf(placed));
      const ids = narrow ? await placeNarrowIds(run, names.sidecar) : null;
      if (ids !== null && ids.code !== 0) throw new SessionFailure("container_failed", textOf(ids));
      await deps.beforeSidecar?.(sessionId);
      await must("container_failed", ["start", names.sidecar]);
      // 強制終了の数は、起動のたびに 0 から始まる
      memoryKills.set(sessionId, 0);
    }
    for (let tries = 0; (await run(["exec", names.container, "docker", "version"])).code !== 0; tries += 1) {
      // 起動に失敗して終わったサイドカーは、待っても応えない
      if (tries >= SIDECAR_TRIES || (await inspectContainer(names.sidecar, sessionId))?.running !== true) throw new SessionFailure("container_failed", textOf(await run(["logs", "--tail", "20", names.sidecar])));
      await wait(1_000);
    }
  };

  /**
   * サイドカーを起こす。ミッションのセッションは Docker を使わない会話もできるので、起こせなければ理由を返して Docker の無いまま始める。
   * Docker を使うリポジトリの開発のセッションは、失敗にする
   */
  const startSidecar = async (i: SessionInstruction, names: Names, tag: string): Promise<string | undefined> => {
    try {
      const narrow = await needsNarrowIds(run, tag);
      await shareWork(tag, names.work, narrow);
      await ensureSidecar(names, i.session_id, narrow);
      return undefined;
    } catch (error) {
      if (missionBranchOf(i) === null || !(error instanceof SessionFailure) || error.code !== "container_failed") throw error;
      deps.onProblem("session_sidecar_not_started");
      // 応えないサイドカーを残さない。次に始めるときに作り直す
      await run(["rm", "--force", names.sidecar]);
      return masks.get(i.session_id)?.(error.text) ?? error.text;
    }
  };

  /** 選ばれたシークレットを受け取り、標準入力でコンテナのメモリの上の置き場へ書く。値を引数に載せない */
  const placeSecrets = async (i: SessionInstruction, container: string): Promise<void> => {
    const secrets = i.secrets !== true ? [] : await deps.receiveSecrets({ session_id: i.session_id, generation: i.generation }).catch(() => null);
    if (signal?.aborted === true) throw new Superseded();
    if (secrets === null) throw new SessionFailure("secrets_unavailable", "");
    setMask(i.session_id, secrets.map(({ value }) => value));
    const placed = await docker(["exec", "--interactive", container, ...SCRIPT, "secrets"], { input: JSON.stringify(secrets), timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (placed?.code !== 0) throw new SessionFailure("secrets_unavailable", placed === null ? "" : textOf(placed));
    deps.onSecretsPlaced?.(i.session_id);
  };

  /**
   * 動いているセッションへ後から足した組を受け取り、伏せる値に足し、要るクラウドの CLI を入れてから、標準入力で置き場を入れ替える。置けたら知らせ secrets_placed を送る。
   * CLI を入れ終えてから置くので、知らせを読んだ AI が、まだ入っていない CLI を打たない。入れられなかった CLI は知らせに添え、値は渡す。
   * 受け取れないか置けなければ、その版を覚えて記録に残す（値も名前も書かない）
   */
  const giveSecretsTo = async (session: { readonly session_id: string; readonly generation: number }, revision: number, receive: NonNullable<SessionManagerDeps["receiveGivenSecrets"]>): Promise<void> => {
    const failed = (): void => {
      if (signal?.aborted !== true) deps.onProblem("session_secrets_not_given");
    };
    const received = await receive(session).catch(() => null);
    const placedRevision = received?.revision ?? revision;
    if (received === null || placedRevision < 1) return failed();
    // 置いた後に出る出力は、置いた時点から伏せる。前に渡した値も残す
    setMask(session.session_id, [...(maskValues.get(session.session_id) ?? []), ...received.secrets.map(({ value }) => value)]);
    const container = sessionNames(session.session_id, machineId).container;
    const missing = await ensureCloudClis(container, clisOfSecretNames(received.secrets.map(({ name }) => name)));
    if (missing.length > 0 && signal?.aborted !== true) deps.onProblem("session_cli_not_updated");
    const placed = await docker(["exec", "--interactive", container, ...SCRIPT, "secrets"], { input: JSON.stringify(received.secrets), timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (placed?.code !== 0) return failed();
    deps.onSecretsPlaced?.(session.session_id);
    report({ ...session, kind: "secrets_placed", revision: placedRevision, ...(missing.length === 0 ? {} : { missing_clis: missing }) });
  };

  /** 読み込みのスクリプトがあり、後から渡した値を次のシェルから読めるか */
  const readsLiveSecrets = async (container: string): Promise<boolean> => (await run(["exec", container, "test", "-r", SECRETS_LOADER]).catch(() => null))?.code === 0;

  /** クラウドの証明を標準入力でコンテナの置き場へ書く。証明を引数に載せない。`how` は session.sh の `cloud` の動き */
  const cloudScript = async (container: string, how: "write" | "empty" | "remove", tokens?: CloudTokens): Promise<boolean> => {
    const placed = await docker(["exec", "--interactive", container, ...SCRIPT, "cloud", how], { input: tokens === undefined ? "" : JSON.stringify(tokens), timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    return placed?.code === 0;
  };

  /** ミッションの証明を標準入力でコンテナの置き場へ書く。空の文字列なら、呼び方だけを置く。null なら消す */
  const placeMissionToken = async (sessionId: string, token: string | null): Promise<boolean> => {
    const { container } = sessionNames(sessionId, machineId);
    const mission = (how: "write" | "remove", input: string) => docker(["exec", "--interactive", container, ...SCRIPT, "mission-token", how], { input, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (token === null) return (await mission("remove", ""))?.code === 0;
    const api = deps.missionApi?.() ?? null;
    if (api === null) return false;
    // nd ランタイムだけが新しくなったコンテナの手順は、まだ `mission-token` を知らない
    await replaceScript(container).catch(() => undefined);
    return (await mission("write", JSON.stringify({ api, token })))?.code === 0;
  };

  /** 渡すと決めたクラウドの証明を受け取って置く。前に置いた証明は残さない */
  const placeCloudTokens = async (i: SessionInstruction, container: string, running: boolean): Promise<void> => {
    // 止めると置き場は空になる。動いているコンテナで始め直すときは、前に渡した証明を残さない。
    // 前の版の手順は `cloud` を知らないが、そのコンテナには証明も無いので、渡さないなら消せなくても続ける
    if (running && i.cloud_tokens === true) await replaceScript(container).catch(() => undefined);
    const removed = !running || (await cloudScript(container, "remove"));
    if (i.cloud_tokens !== true) return;
    if (!removed) throw new SessionFailure("secrets_unavailable", "");
    const received = await deps.receiveCloudTokens({ session_id: i.session_id, generation: i.generation }).then(
      () => true,
      () => false,
    );
    if (signal?.aborted === true) throw new Superseded();
    if (!received) throw new SessionFailure("secrets_unavailable", "");
  };

  // ---- 相談の材料の受け渡し（docs/nd-factory/mission-work.md の「相談のコンテナ」） ----

  /**
   * GitHub から読んだ材料を、受け渡しのボリュームで相談の作業場所へ渡す。GitHub のログインを渡す一時のコンテナには、相談の作業場所をマウントしない。
   * 作業場所をマウントする一時のコンテナは、ログインもネットワークも持たない
   */
  const withExchange = async <T>(i: SessionInstruction, tag: string, work: (steps: { github: ExchangeStep; workplace: ExchangeStep }) => Promise<T>): Promise<T> => {
    const names = sessionNames(i.session_id, machineId);
    const clear = async (): Promise<void> => {
      if ((await inspect("volume", names.exchange, i.session_id)) !== null) await must("container_failed", ["volume", "rm", names.exchange]);
    };
    await clear();
    await ensureVolume(names.exchange, i.session_id);
    const step = async (mounts: readonly string[], command: readonly string[], otherwise: SessionProblemCode): Promise<string> => await script(await launch(oneOff(tag, ["--cap-drop", "ALL", ...volume(names.exchange, EXCHANGE), ...mounts], command), LONG_MS), otherwise);
    try {
      return await work({
        github: async (command, otherwise) => await step(authMounts(names.auth, ["gh"]), command, otherwise),
        workplace: async (command, otherwise) => await step(["--network", "none", ...volume(names.work, WORK)], command, otherwise),
      });
    } finally {
      await clear().catch(() => undefined);
    }
  };

  /** 相談のセッションの AI は自分で push する。前の API が残した push の指示には、しないことだけを知らせる */
  const refusePush = async (_i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("push");
    throw new SessionFailure("push_failed", "GitHub へは、このセッションの AI が直に push します。会話で頼んでください");
  };

  /**
   * 人が読んだ文を、既存のプロジェクトの Issue にする（work-repository.md の「既存のプロジェクトへ伝える」）。本人の GitHub のログインのある一時のコンテナで行い、
   * 相談の作業場所はマウントしない。文は標準入力で渡し、ログにも記録にも出さない。作り始めた後に止まったら、作ったものを返し、作り直さない
   */
  const hand = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("hand");
    const { handover } = i;
    if (i.consultation === undefined || handover === undefined) throw new SessionFailure("hand_failed", "");
    const names = sessionNames(i.session_id, machineId);
    const args = oneOff(await ensureImage(), ["--interactive", "--cap-drop", "ALL", ...authMounts(names.auth, ["gh"])], ["consult-issue", handover.repository, handover.private ? "private" : "public"]);
    refuseUnsafeArgs(args);
    const result = await docker(args, { input: JSON.stringify(handover.texts), timeoutMs: LONG_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => ({ code: 124, stdout: "", stderr: "" }));
    const urls = handedUrls(result.stdout);
    // 時間切れでは、作ったかを確かめられない
    const code = result.code === 0 ? null : (EXIT_CODES[result.code] ?? (result.code === 124 ? "hand_unknown" : "hand_failed"));
    return { session_id: i.session_id, generation: i.generation, kind: "handed", urls, problem: code === null ? null : { code, text: tail(result.stderr) } };
  };

  /**
   * 覚えた設定の写しを、リポジトリを取得する前に置く。session.sh の `clone` と `start` が、これでサブリポジトリを取得し、計画へ加える。
   * まだ受け取っていなければ置かず、次に受け取ったときに置く。置けなくても始める
   */
  const placeReceivedProject = async (sessionId: string): Promise<void> => {
    const text = receivedProjects.get(sessionId);
    if (text === undefined) placedProjects.delete(sessionId);
    else await placeProject(sessionId, text, false);
  };

  /** Claude Code を起動する前に渡し、最初の工程から効かせる */
  const deliverSettings = (i: SessionInstruction, container: string): Promise<void> => deps.deliverSettings(i.session_id, container).catch(() => deps.onProblem("ndf_settings_not_delivered"));

  const start = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    try {
      return await startSession(i, step);
    } finally {
      // 途中でコンテナを作り直していれば、置いたファイルも消えている。次のハートビートで置き直す
      documentPlaces.delete(i.session_id);
      numberLists.delete(i.session_id);
    }
  };

  /** 認証と会話の受け渡しのボリュームを用意し、マシンの GitHub のアカウントで書き込めるかを確かめる */
  const prepareAccess = async (i: SessionInstruction, names: Names, tag: string): Promise<void> => {
    if ((await inspect("volume", names.auth, "shared")) === null) await must("container_failed", ["volume", "create", ...labels("shared", "auth"), names.auth]);
    // 開発コンテナと同じボリューム。あれば何もしない
    await must("container_failed", ["volume", "create", RELAY_VOLUME]);
    await script(await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(names.auth, "/auth"), ...volume(RELAY_VOLUME, RELAY_ROOT)], ["init", i.session_id])), "container_failed");
    await ensureCollector();
    // 確かめられなければ始めない（machine-security.md の T8）
    await script(await launch(oneOff(tag, ["--cap-drop", "ALL", ...authMounts(names.auth)], ["access", i.repository, ...(i.consultation === undefined ? [] : ["private"])])), "clone_failed");
  };

  /**
   * 今あるコンテナ。シークレットの置き場か、相談のラベルかログインが足りなければ消して null を返す。クラウドの CLI は作り直さず、動いているコンテナへ入れる。
   * 止まっているコンテナが今のものと違うプロジェクトの Dockerfile から作られていて、今のプロジェクトのイメージを用意できていれば、作り直す（project-images.md の「動いているセッション」）
   */
  const usableContainer = async (i: SessionInstruction, names: Names, chosen: ProjectChoice): Promise<Inspected | null> => {
    const found = await inspectContainer(names.container, i.session_id);
    if (found === null) return null;
    const lacksSecrets = (i.secrets === true || i.cloud_tokens === true) && !found.secrets;
    // 相談のラベルの無い前のコンテナでは差分を読めず、ログインの無い前のコンテナでは GitHub・Codex・Kiro を使えない
    const lacksConsult = i.consultation !== undefined && !(found.consult && found.github);
    // 印の無い前のミッションのコンテナでは、承認と質問がフロントに出ない
    const lacksAsks = missionBranchOf(i) !== null && !found.asks;
    const otherDockerfile = !found.running && chosen.problem === undefined && found.dockerfile !== chosen.dockerfile;
    if (!lacksSecrets && !lacksConsult && !lacksAsks && !otherDockerfile) return found;
    // 置き場・ラベル・マウントは作るときにしか決められない。作業も会話もボリュームにあるので、コンテナだけを作り直す
    await halt(i);
    if ((await inspectContainer(names.sidecar, i.session_id)) !== null) await must("container_failed", ["rm", "--force", names.sidecar]);
    await must("container_failed", ["rm", "--force", names.container]);
    return null;
  };

  /**
   * 別の PC から戻す前に、作業場所を始めの中身にする。この PC に前の作業場所が残っていれば、使わずに中へよけて残す（session-move.md の「移した先での戻し方」）。
   * 出力にはファイルの名前が混ざりうるので、失敗の文に入れない
   */
  const freshenWork = async (i: SessionInstruction, names: Names, tag: string): Promise<void> => {
    for (const name of [names.sidecar, names.container]) if ((await inspectContainer(name, i.session_id)) !== null) await must("container_failed", ["rm", "--force", name]);
    await ensureVolume(names.work, i.session_id);
    const made = await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(names.work, FRESH_WORK)], ["fresh-work", FRESH_WORK]), START_MS);
    if (made.code !== 0) throw new SessionFailure("carry_failed", "");
  };

  /** 受け取った再開用のコピーを戻す。戻す処理と NDF を先に今の版にし、元の PC より古い NDF に記録を読ませない */
  const restoreCarry = async (i: SessionInstruction, container: string, step: Step): Promise<void> => {
    if (i.carry !== true) return;
    step("carry");
    await refreshFiles(container);
    await updateNdf(container);
    await deps.carryIn?.restore(i).catch((error: unknown) => {
      throw new SessionFailure(error instanceof CarryRefused && error.code === "invalid" ? "carry_invalid" : "carry_failed", "");
    });
  };

  /** Claude Code とスーパーバイザーを起こす直前に、この PC で起こしてよいかを確かめる（session-move.md の「2 台で動かさない守り」）。確かめられなければ起こさない */
  const mustBeGranted = async (i: SessionInstruction): Promise<void> => {
    if (deps.carryIn !== undefined && !(await deps.carryIn.claim(i))) throw new SessionFailure("claim_failed", "");
  };

  const createContainer = async (i: SessionInstruction, names: Names, { image, dockerfile }: ProjectChoice): Promise<void> => {
    await ensureVolume(names.work, i.session_id);
    const made = await launch([
      "create",
      "--name",
      names.container,
      "--hostname",
      names.host,
      ...labels(i.session_id, "session"),
      ...(i.consultation === undefined ? [] : ["--label", `${CONSULT_REPO_LABEL}=${i.repository}`, "--label", `${CONSULT_BRANCH_LABEL}=${i.branch ?? ""}`]),
      "--label",
      `${REPOSITORY_LABEL}=${i.repository}`,
      "--label",
      `${PROJECT_DOCKERFILE_LABEL}=${dockerfile}`,
      "--init",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--env",
      `NDF_MACHINE=${names.host}`,
      "--env",
      `ND_RELAY_CONTAINER_NAME=${i.repository.slice(i.repository.indexOf("/") + 1)}`,
      "--env",
      `NDF_HOST_DISK_FILE=${hostDiskFile(i.session_id)}`,
      // テーマの相談では、会話のほかに写しを残さないよう渡さない。シークレットの置き場は、アカウントのものを受け取るミッションのセッションには付ける
      ...(isThemeTalk(i) ? [] : ["--env", ASK_SCREEN_ENV]),
      ...(i.consultation === undefined || i.secrets === true ? ["--tmpfs", SECRETS_TMPFS] : []),
      ...volume(names.work, WORK),
      ...authMounts(names.auth),
      ...volume(RELAY_VOLUME, `${RELAY_ROOT}/${i.session_id}`, `,volume-subpath=${i.session_id}`),
      image,
    ]);
    if (made.code !== 0) throw new SessionFailure("container_failed", textOf(made));
  };

  const execIn = async (names: Names, command: readonly string[], timeoutMs: number, options: readonly string[] = []): Promise<CommandResult> => await run(["exec", ...options, names.container, ...SCRIPT, ...command], timeoutMs);
  /** 会話を起こす手順 `start` を打つ。延長に答えられる印があれば、セッションの中継にそれを名乗らせる（context-extension.md） */
  const startClaude = async (i: SessionInstruction, names: Names, more: readonly string[] = []): Promise<void> => {
    const result = await execIn(names, ["start", i.session_id, i.repository, ...more], START_CLAUDE_MS, i.context_extension === true ? ["--env", "ND_CONTEXT_EXTENSION=1"] : []);
    const relaunched = result.stdout.split("\n").find((line) => line.startsWith(RELAUNCHED_PREFIX));
    if (relaunched !== undefined) deps.onStartTrouble?.(i.session_id, { step: "claude", problem: "claude_failed", text: relaunched.slice(RELAUNCHED_PREFIX.length), relaunched: true });
    await script(result, "claude_failed");
  };

  /**
   * Claude Code を起動する前に、手順と AI の CLI と NDF を今の版にし、設定と対話の言語を渡す。対話の言語は、指示に無ければ前に置いたものを消す。
   * 置けなくても始める（会話は Claude Code の言語の設定のまま始まる）
   */
  const refreshContainer = async (i: SessionInstruction, container: string): Promise<void> => {
    await refreshFiles(container);
    await updateClis(container, i.clis ?? []);
    // 移ってきたときは、コピーを戻す前に新しくしてある
    if (i.carry !== true) await updateNdf(container);
    await deliverSettings(i, container);
    if (!(await writeRootFile(container, SESSION_LANGUAGE_FILE, sessionLanguageText(i.language))) && signal?.aborted !== true) deps.onProblem("session_language_not_placed");
  };

  /**
   * 人が選んだプロジェクトの材料の写しを、相談の作業場所の外（clone の外）に置き換える（work-repository.md の「材料を足す」）。始めるたびと再開するたびに読み直し、
   * 渡されなかったプロジェクト（選ばなくなったか、見えなくなったもの）の写しは消す。読めなかったリポジトリを返し、そのリポジトリの写しが無くても始める
   */
  const copyMaterials = async (i: SessionInstruction, github: ExchangeStep, workplace: ExchangeStep): Promise<string[]> => {
    const materials = i.materials ?? [];
    const since = new Date(now() - MATERIAL_CLOSED_DAYS * 86_400_000).toISOString().slice(0, 10);
    const unread: string[] = [];
    for (const { project_id, repositories } of materials) {
      for (const r of repositories) {
        await github(["consult-material", project_id, r.github_repo, r.primary ? "yes" : "no", r.branch ?? "", since, ...r.doc_paths], "clone_failed").catch((error: unknown) => {
          if (error instanceof Superseded) throw error;
          unread.push(`${project_id}/${r.github_repo}`);
        });
      }
    }
    // 消せなければ始めない。見えなくなったプロジェクトの写しを、AI に読ませない
    await workplace(["consult-materials", ...materials.map((m) => m.project_id)], "clone_failed");
    if (unread.length > 0) deps.onProblem("consultation_material_not_read");
    return unread;
  };

  /** 写しに、いつ読んだか・進み・入れなかった件数の案内を、会話の利用者の権限で書く。本文は引数に載せず、標準入力で渡す。書けなくても始める */
  const noteMaterials = async (i: SessionInstruction, container: string, unread: readonly string[]): Promise<void> => {
    const materials = i.materials ?? [];
    if (materials.length === 0) return;
    const projects = materials.map(({ project_id, name, repositories, progress }) => ({ project_id, name, repositories: repositories.map((r) => r.github_repo), progress, unread: repositories.map((r) => r.github_repo).filter((repo) => unread.includes(`${project_id}/${repo}`)) }));
    const input = JSON.stringify({ read_at: new Date(now()).toISOString(), projects });
    const noted = await docker(["exec", "--interactive", container, ...SCRIPT, "consult-notes"], { input, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (signal?.aborted === true) throw new Superseded();
    if (noted?.code !== 0) deps.onProblem("consultation_materials_not_noted");
  };

  /**
   * ミッションシナリオ（設定の手順書）のプラグインを root で置く。`wanted` が偽なら、前に置いたものを消す（mission-scenarios.md の「配り方」）。
   * 置けなければ記録に残し、ミッションシナリオの無いまま始める
   */
  const placeMissionScenarios = async (container: string, wanted: boolean): Promise<void> => {
    const input = JSON.stringify(wanted ? missionScenarioFiles : {});
    const placed = await docker(["exec", "--interactive", "--user", "0", container, ...SCRIPT, "mission-scenarios"], { input, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (signal?.aborted === true) throw new Superseded();
    if (placed?.code !== 0) deps.onProblem("mission_scenarios_not_placed");
  };

  /**
   * ミッションのセッションにだけ要るものを、会話の前に置く（mission-freedom.md の「新しい形」）。
   * NDF に承認の証拠との照合を求める印だけは、置けなければ始めない。無いまま始めると、中の AI が打った承認を NDF が受ける
   */
  const placeMission = async (i: SessionInstruction, container: string, dockerProblem: string | undefined): Promise<void> => {
    if (!(await writeApprovalFile(container, APPROVAL_EVIDENCE_MODE.file, APPROVAL_EVIDENCE_MODE.text))) {
      if (signal?.aborted === true) throw new Superseded();
      throw new SessionFailure("container_failed", "承認の証拠の置き場を用意できませんでした");
    }
    // 置けなければ記録に残し、案内からオンボーディングの決まりを外して始める
    if (!(await writeRootFile(container, ONBOARDING_FILE, onboardingDefinitions())) && signal?.aborted !== true) deps.onProblem("onboarding_not_placed");
    await placeMissionScenarios(container, deps.usesMissionScenarios?.() === true);
    // 会話の案内が、Docker を使えない理由を読む。起こせれば前に置いたものを消す。置けなくても始める
    if (!(await writeRootFile(container, DOCKER_PROBLEM_FILE, dockerProblem === undefined ? "" : JSON.stringify({ text: dockerProblem }))) && signal?.aborted !== true) deps.onProblem("docker_problem_not_noted");
    // 証明は、始めたと知らせた後に届く。案内に載せる呼び方だけを、会話の前に置く
    if ((deps.missionApi?.() ?? null) !== null && !(await placeMissionToken(i.session_id, "")) && signal?.aborted !== true) deps.onProblem("mission_token_not_placed");
  };

  /** 会話を起こす手順 `start` に渡す、テーマの ID・theme.md の案のフォルダ・ミッションのセッションのブランチ。開発のセッションでは空 */
  const consultationArgs = (i: SessionInstruction): string[] => {
    if (i.consultation === undefined) return [];
    const { theme_id, folder } = i.consultation;
    const mission = missionBranchOf(i);
    if (mission !== null) return [theme_id, folder ?? "", mission];
    return folder === undefined ? [theme_id] : [theme_id, folder];
  };

  /** リポジトリを取得する手順 `clone` に渡す、取得するブランチと、ミッションのセッションのブランチ。ミッションのセッションは既定のブランチを取得し、初めて取得したときに自分のブランチを起こす */
  const branchArgs = (i: SessionInstruction): string[] => {
    const mission = missionBranchOf(i);
    if (mission !== null) return ["", mission];
    // 移ってきたときは既定のブランチを取る。元のブランチは、GitHub に無いことがある。戻す処理が、元のブランチにする
    return [i.carry === true && i.consultation === undefined ? "" : (i.branch ?? "")];
  };

  /**
   * 止まっていたコンテナの `/tmp` を、Claude Code とスーパーバイザーを起こす前に空にする（`docker start` では消えない）。
   * セッションの利用者で消す（コンテナは管理者の権限を持たない）。消せなかったものは件数と量を残して、止めずに始める
   */
  const clearTmp = async (sessionId: string, container: string): Promise<void> => {
    const result = await run(["exec", container, "sh", "-c", CLEAR_TMP]).catch(() => null);
    const [left = Number.NaN, kilobytes = Number.NaN] = (result?.code === 0 ? result.stdout.trim().split(/\s+/) : []).map(Number);
    if (!Number.isFinite(left) || !Number.isFinite(kilobytes)) deps.onProblem("session_tmp_not_cleared");
    else if (left > 0) deps.onTmpNotCleared?.(sessionId, left, kilobytes);
  };

  /** 使えるコンテナを作るか見つけて起こす */
  const bringUpContainer = async (i: SessionInstruction, names: Names, chosen: ProjectChoice): Promise<BroughtUp> => {
    const found = await usableContainer(i, names, chosen);
    if (found === null) await createContainer(i, names, chosen);
    const running = found?.running === true;
    if (!running) {
      // サイドカーは、前に起動したときのネットワークを持ったままなので、止めておく
      if ((await inspectContainer(names.sidecar, i.session_id))?.running === true) await must("container_failed", ["stop", names.sidecar]);
      await must("container_failed", ["start", names.container]);
      // 作ったばかりのコンテナの /tmp は空なので、止まっていたコンテナだけを片付ける
      if (found !== null) await clearTmp(i.session_id, names.container);
    }
    return { running, keepsValues: running && found.secrets };
  };

  /**
   * 「前のセッションから続ける」で選ばれた引継ぎ文書を受け取り、同じリポジトリの clone の .ndf/handoff/ に会話の利用者の権限で置く（session-handoffs.md の「置く決まり」）。
   * 同じ名前のファイルがあれば上書きしない。置けなくてもセッションは始め、記録に残す。本文は引数に載せず、標準入力で渡す
   */
  const placeHandoff = async (i: SessionInstruction, container: string, step: Step): Promise<void> => {
    if (i.handoff !== true) return;
    step("handoff");
    const handed = await deps.receiveHandoff({ session_id: i.session_id, generation: i.generation }).catch(() => null);
    if (signal?.aborted === true) throw new Superseded();
    const placed = handed === null ? null : await docker(["exec", "--interactive", container, ...SCRIPT, "handoff", handed.repository, handed.name], { input: handed.body, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (placed?.code !== 0) deps.onProblem("session_handoff_not_placed");
  };

  /** シークレットとクラウドの証明を置く。止めると置き場は空になる。動いているコンテナで始め直すときは、前に渡した値を残さない */
  const placeValues = async (i: SessionInstruction, container: string, running: boolean, keepsValues: boolean, step: Step): Promise<void> => {
    if (i.secrets === true || i.cloud_tokens === true) step("secrets");
    if (i.secrets === true || keepsValues) await placeSecrets(i, container);
    if (i.cloud_tokens === true || keepsValues) await placeCloudTokens(i, container, running);
  };

  const startSession = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    // 使用するチームでないか、チームが分からなければ、何も作らずに断る
    if (i.team_id === undefined || !teams.includes(i.team_id)) throw new SessionFailure("team_not_enabled", "");
    // ストレージが停止の段階なら、新しいセッションも再開も始めない。動いているものは止めない
    if (deps.startsStopped?.() === true) throw new SessionFailure("storage_low", "");
    // 前の世代の証明は入れ替えない。渡すなら、下で受け取り直す
    deps.forgetCloudTokens(i.session_id);
    await deps.holdMissionToken?.(i.session_id);
    const names = sessionNames(i.session_id, machineId);
    step("image");
    const usable = await version();
    if (usable !== "ready") throw new SessionFailure(usable, "");
    // 予備タンクを確かめる前は、イメージも組み立てずに断る（コンテナを起こす引数は、実行器の判定でも断る）
    if (deps.containersAllowed?.() === false) throw new SessionFailure("storage_reserving", "");
    if (i.carry === true) {
      if (deps.carryIn === undefined) throw new SessionFailure("carry_failed", "");
      // 前に移ってきたときの残りを捨て、イメージとコンテナの用意と並べて受け取る
      await deps.carryIn.forget(i.session_id);
      deps.carryIn.receive(i);
    }
    const tag = await ensureImage();

    step("access");
    await prepareAccess(i, names, tag);

    // テーマの相談は、開発の作業をしないので共通のイメージで始め、サイドカーも付けない
    const themeTalk = isThemeTalk(i);
    let chosen: ProjectChoice = { image: tag, dockerfile: PROJECT_DOCKERFILE_NONE };
    if (!themeTalk) {
      step("project_image");
      chosen = await projectImageOf(i.repository, names.auth, tag);
    }

    step("container");
    if (i.carry === true) await freshenWork(i, names, tag);
    const { running, keepsValues } = await bringUpContainer(i, names, chosen);

    step("repository");
    await placeReceivedProject(i.session_id);
    const cloned = await script(await execIn(names, ["clone", i.repository, ...branchArgs(i)], LONG_MS), "clone_failed");
    const unread = i.consultation === undefined ? [] : await withExchange(i, tag, async ({ github, workplace }) => await copyMaterials(i, github, workplace));
    await restoreCarry(i, names.container, step);
    // ミッションのセッションは ndf-home のほかのリポジトリも clone して開発するので、ndf-home が Docker を使わなくても付ける
    let dockerProblem: string | undefined;
    if (missionBranchOf(i) !== null || (!themeTalk && cloned.includes("docker: yes"))) {
      step("sidecar");
      dockerProblem = await startSidecar(i, names, tag);
    }

    await placeHandoff(i, names.container, step);
    await placeValues(i, names.container, running, keepsValues, step);

    step("claude");
    await refreshContainer(i, names.container);
    if (i.consultation !== undefined) {
      await noteMaterials(i, names.container, unread);
      // 前の版が置いた管理の設定。Claude Code の起動の前に消す。消せなければ記録に残し、道具が断たれたまま始める
      if (!(await writeRootFile(names.container, OLD_MANAGED_SETTINGS_FILE, "")) && signal?.aborted !== true) deps.onProblem("managed_settings_not_removed");
    }
    if (missionBranchOf(i) !== null) await placeMission(i, names.container, dockerProblem);
    // 会話の案内が、共通のイメージで始めた理由を読む。用意できれば前に置いたものを消す。置けなくても始める
    if (!(await writeRootFile(names.container, PROJECT_IMAGE_FILE, chosen.problem === undefined ? "" : JSON.stringify(chosen.problem))) && signal?.aborted !== true) deps.onProblem("project_image_not_noted");
    await mustBeGranted(i);
    await startClaude(i, names, consultationArgs(i));
    // 起動の前に今の版を置けなかったコンテナでは、上の手順が hook を前の版に戻す
    await refreshHook(i.session_id);
    const facts = themeTalk ? undefined : repositoryFactsOf(cloned);
    // シークレットの置き場を付けない相談には、後からも渡せない
    const live = (i.consultation === undefined || i.secrets === true) && (await readsLiveSecrets(names.container));
    return { session_id: i.session_id, generation: i.generation, kind: "running", ...(facts === undefined ? {} : { repository: facts }), ...(live ? { live_secrets: true as const } : {}), ...(chosen.problem === undefined ? {} : { project_image: chosen.problem }), ...(dockerProblem === undefined ? {} : { docker_problem: dockerProblem }) };
  };

  // ---- 止める・削除する ----

  /** 止める手順の出力の「left: <JSON>」の行（支度で済まなかったもの）。無いか読めなければ null */
  const leftOf = (stdout: string): StopLeft | null => {
    const line = stdout.split("\n").find((l) => l.startsWith(LEFT_PREFIX));
    if (line === undefined) return null;
    try {
      const left = stopLeft.safeParse(JSON.parse(line.slice(LEFT_PREFIX.length)));
      return left.success ? left.data : null;
    } catch {
      return null;
    }
  };

  /** 新しい世代の指示が来ていれば、この指示を打ち切る */
  const superseded = (i: SessionInstruction): void => {
    if ((latest.get(i.session_id) ?? 0) > i.generation) throw new Superseded();
  };

  /**
   * 止める。動いていたコンテナを止める前の支度で済まなかったものを返す（強制と、動いていなかったときは null）。`step` を渡すと、支度の段階を知らせる。
   * 支度の間に新しい世代の指示（取りやめか強制への切り替え）が来たら、手順に打ち切りの印を置き、コンテナを止めずに新しい指示に任せる
   */
  const halt = async (i: SessionInstruction, step?: Step): Promise<StopLeft | null> => {
    deps.forgetCloudTokens(i.session_id);
    await deps.holdMissionToken?.(i.session_id);
    const names = sessionNames(i.session_id, machineId);
    const found = await inspectContainer(names.container, i.session_id);
    let left: StopLeft | null = null;
    if (found?.running === true) {
      // 動き続けているコンテナの手順は、始めたときの版のままである。入れ替えられなければ、その版で区切る
      await replaceScript(names.container).catch(() => undefined);
      superseded(i);
      preparing.set(i.session_id, { generation: i.generation, container: names.container });
      // 強制なら、区切りを待たずに、会話の ID と止めた実行の番号だけを残す
      const stopping = stopScript(names.container, i.repository, i.force === true);
      const ended = await run(stopping.args, stopping.timeoutMs, undefined, step === undefined ? undefined : stepsOut(step)).finally(() => {
        if (preparing.get(i.session_id)?.generation === i.generation) preparing.delete(i.session_id);
      });
      superseded(i);
      // 区切れなくても止める。続きは NDF と Claude Code の記録から始まる
      if (ended.code !== 0) deps.onProblem("session_stop_not_clean");
      left = leftOf(ended.stdout);
    }
    if ((await inspectContainer(names.sidecar, i.session_id))?.running === true) await must("stop_failed", ["stop", names.sidecar]);
    if (found?.running === true) await must("stop_failed", ["stop", names.container]);
    return left;
  };

  /** 止まった実行の続きを流す。始まったことだけを知らせ、進みは次に読むキューで届く */
  const continueRun = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("run");
    if (i.team_id === undefined || !teams.includes(i.team_id)) throw new SessionFailure("team_not_enabled", "");
    const { container } = sessionNames(i.session_id, machineId);
    if (i.issue === undefined || (await inspectContainer(container, i.session_id))?.running !== true) throw new SessionFailure("run_not_started", "");
    await replaceScript(container);
    await script(await run(["exec", container, ...SCRIPT, "run", i.repository, String(i.issue)], START_MS), "run_not_started");
    return { session_id: i.session_id, generation: i.generation, kind: "run_started" };
  };

  const stop = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("stop");
    const left = await halt(i, step);
    const names = sessionNames(i.session_id, machineId);
    const container = await inspectContainer(names.container, i.session_id);
    // 一覧で、作業の残るセッションを見分ける。数えられなくても止まっているので、失敗にしない
    const unsaved = container === null ? null : await countUnsaved(names.work, container.image).catch(() => UNCOUNTED);
    const leftover = left === null || (left.unpushed.length === 0 && left.runs.length === 0 && left.sub_runs === undefined && left.queue === undefined && left.handoff_missed === undefined && left.handoff_skipped === undefined) ? {} : { left };
    return { session_id: i.session_id, generation: i.generation, kind: "stopped", ...(unsaved === null || !hasUnsavedWork(unsaved) ? {} : { unsaved }), ...leftover };
  };

  /** 削除で失われるものを、ボリュームを読むだけの一時のコンテナで数える。数えられなければ unknown */
  const countUnsaved = async (work: string, tag: string | null): Promise<UnsavedWork> => {
    const result = tag === null ? null : await launch(oneOff(tag, ["--cap-drop", "ALL", "--network", "none", ...volume(work, WORK, ",readonly")], ["unsaved"]), START_MS);
    try {
      if (result?.code === 0) return unsavedWork.parse(JSON.parse(result.stdout));
    } catch {
      // 下で unknown にする
    }
    return UNCOUNTED;
  };

  const remove = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("delete");
    deps.forgetCloudTokens(i.session_id);
    const ident = { session_id: i.session_id, generation: i.generation };
    const names = sessionNames(i.session_id, machineId);
    const container = await inspectContainer(names.container, i.session_id);
    const sidecar = await inspectContainer(names.sidecar, i.session_id);
    const work = await inspect("volume", names.work, i.session_id);
    const images = await inspect("volume", names.images, i.session_id);
    const exchange = await inspect("volume", names.exchange, i.session_id);
    if (work !== null) {
      const tag = container?.image ?? (await ensureImage().catch(() => null));
      const check = async (running: boolean): Promise<SessionReport | null> => {
        const unsaved = await countUnsaved(names.work, tag);
        return !hasUnsavedWork(unsaved) || sameUnsaved(unsaved, i.confirmed) ? null : { ...ident, kind: "unsaved", state: running ? "running" : "stopped", unsaved };
      };
      const refused = await check(container?.running === true);
      if (refused !== null) return refused;
      if (container?.running === true) {
        // 数えてから止まるまでの間にも、作業は進む。止めた後にもう一度数える
        await halt(i, step);
        step("delete");
        const changed = await check(false);
        if (changed !== null) return changed;
      }
    }
    if (sidecar !== null) await must("delete_failed", ["rm", "--force", names.sidecar]);
    if (container !== null) await must("delete_failed", ["rm", "--force", names.container]);
    if (images !== null) await must("delete_failed", ["volume", "rm", names.images]);
    if (exchange !== null) await must("delete_failed", ["volume", "rm", names.exchange]);
    // 相談の会話は、サーバーからも消える。残りを送り直さないよう、受け渡しの場所を先に消す
    if (i.consultation !== undefined) await script(await launch(oneOff(container?.image ?? (await ensureImage()), ["--user", "0", "--network", "none", ...volume(RELAY_VOLUME, RELAY_ROOT)], ["forget", i.session_id])), "delete_failed");
    if (work !== null) await must("delete_failed", ["volume", "rm", names.work]);
    await deps.carryIn?.forget(i.session_id);
    await deps.forgetLeft?.(i.session_id);
    return { ...ident, kind: "deleted" };
  };

  // ---- 指示の受け取り ----

  const report = (next: SessionReport): void => {
    // 段階の知らせは最後の 1 つで足りる
    pending = [...pending.filter((r) => !(r.session_id === next.session_id && r.kind === "step")), next];
    deps.onReport();
  };

  const handle = async (i: SessionInstruction): Promise<void> => {
    const ident = { session_id: i.session_id, generation: i.generation };
    let at: SessionStep = i.kind === "start" ? "image" : i.kind;
    const step: Step = (next) => {
      if (signal?.aborted === true || (latest.get(i.session_id) ?? 0) > i.generation) throw new Superseded();
      at = next;
      report({ ...ident, kind: "step", step: next });
    };
    // 手順が落ちたときの出力には、渡した値が出ることがある
    const mask = (text: string): string => masks.get(i.session_id)?.(text) ?? text;
    try {
      await deps.releaseCarry?.(i.session_id);
      // コンテナを止めるか作り直す指示の間は、後の分を戻さない
      if (i.kind === "start" || i.kind === "stop" || i.kind === "delete") await deps.carryIn?.release(i.session_id);
      // 利用者が PC を休ませている間は、始める指示を行わない（pc-stop.md の「自動では動き出さない」）。止める・消す指示は行う
      if ((i.kind === "start" || i.kind === "run") && (await deps.machineStopped?.()) === true) throw new SessionFailure("machine_stopped", "");
      report(await (i.kind === "start" ? start(i, step) : i.kind === "stop" ? stop(i, step) : i.kind === "push" ? refusePush(i, step) : i.kind === "hand" ? hand(i, step) : i.kind === "run" ? continueRun(i, step) : remove(i, step)));
    } catch (error) {
      if (i.carry === true) await deps.carryIn?.release(i.session_id);
      if (error instanceof Superseded || signal?.aborted === true) return;
      const otherwise: SessionProblemCode = i.kind === "start" ? "container_failed" : i.kind === "stop" ? "stop_failed" : i.kind === "push" ? "push_failed" : i.kind === "hand" ? "hand_failed" : i.kind === "run" ? "run_not_started" : "delete_failed";
      if (!(error instanceof SessionFailure)) deps.onProblem("session_error");
      const problem = error instanceof SessionFailure ? { code: error.code, text: mask(error.text) } : { code: otherwise, text: "" };
      if (i.kind === "start") deps.onStartTrouble?.(i.session_id, { step: at, problem: problem.code, text: problem.text, relaunched: false });
      report({ ...ident, kind: "failed", step: at, problem });
    }
  };

  /** 相談の作業場所を、ログインもネットワークも無い一時のコンテナで読み、差分を作る */
  const consultationDiff = async (sessionId: string): Promise<ConsultationDiff | null | undefined> => {
    const names = sessionNames(sessionId, machineId);
    const found = await inspect("container", names.container, sessionId).catch(() => null);
    const own = (found?.["Config"] as { Labels?: Record<string, string> } | undefined)?.Labels ?? {};
    const repository = own[CONSULT_REPO_LABEL];
    const tag = repository === undefined ? null : await presentImage().catch(() => null);
    if (repository === undefined || tag === null) return undefined;
    const result = await run(oneOff(tag, ["--cap-drop", "ALL", "--network", "none", ...volume(names.work, WORK)], ["consult-diff", repository, own[CONSULT_BRANCH_LABEL] ?? ""]), SHORT_MS).catch(() => null);
    return result?.code === 0 ? diffOf(result.stdout) : undefined;
  };

  const missions = async (): Promise<string[]> => {
    const format = `{{.Label "${SESSION_LABEL}"}} {{.Label "${CONSULT_BRANCH_LABEL}"}}`;
    const result = await run(["ps", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--filter", `label=${CONSULT_REPO_LABEL}`, "--filter", "status=running", "--format", format]).catch(() => null);
    return (result?.code === 0 ? result.stdout.split("\n") : []).flatMap((line) => {
      const [sessionId = "", branch = ""] = line.trim().split(" ");
      return sessionId !== "" && branch === `mission/${sessionId}` ? [sessionId] : [];
    });
  };

  const maskOfSession = async (sessionId: string): Promise<Mask | null> => {
    const known = masks.get(sessionId);
    if (known !== undefined) return known;
    const result = await run(["exec", sessionNames(sessionId, machineId).container, "sh", "-c", READ_SECRETS]).catch(() => null);
    if (result?.code !== 0) return null;
    try {
      setMask(sessionId, valuesIn(result.stdout));
    } catch {
      return null;
    }
    return masks.get(sessionId) ?? null;
  };

  return {
    consultationDiff,
    missions,
    runnerOf: (sessionId, command) => async (args, opts = {}) => {
      const { cwd, ...rest } = opts;
      const inside = command === "ndf" ? ndfInSession(args) : [command, ...args];
      const result = await docker(["exec", ...(cwd === undefined ? [] : ["--workdir", cwd]), sessionNames(sessionId, machineId).container, ...inside], rest);
      // `ndf` は渡したシークレットを読むので、理由として人へ見せる失敗の出力から値を伏せる。渡した値が分からなければ、出力を使わない
      return command === "ndf" && result.code !== 0 ? maskedResult(result, (await maskOfSession(sessionId)) ?? (() => "")) : result;
    },
    placeCloudTokens: async (sessionId, tokens) => await cloudScript(sessionNames(sessionId, machineId).container, tokens === null ? "empty" : "write", tokens ?? undefined),
    placeMissionToken,
    takesApprovalEvidence: async (sessionId) => (await inspectContainer(sessionNames(sessionId, machineId).container, sessionId))?.mission === true,
    placeApprovalEvidence: async (sessionId, evidence) => await writeApprovalFile(sessionNames(sessionId, machineId).container, approvalEvidenceFile(evidence), `${JSON.stringify(evidence)}\n`),
    maskOf: maskOfSession,
    state: async () => {
      const state = await version();
      const free = Math.max(0, Math.floor((deps.freeMemory ?? freemem)()));
      const format = `{{.Label "${LABEL}.session"}} {{.State}}`;
      const result = state === "docker_unavailable" ? null : await run(["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--format", format]).catch(() => null);
      if (result === null || result.code !== 0) return { state, free_memory_bytes: free };
      const sessions = result.stdout.split("\n").flatMap((line): NonNullable<HeartbeatContainers["sessions"]> => {
        const [session_id, status] = line.trim().split(" ");
        if (session_id === undefined || session_id === "") return [];
        if (status !== "running") return [{ session_id, state: "stopped" as const }];
        // 待機モードは、手順の出力で確かめたセッションだけを載せる（確かめる前は、サーバーが前の値を残す）
        const standby = standbys.get(session_id);
        return [{ session_id, state: "running" as const, ...(standby === undefined ? {} : { standby_at: standby }) }];
      });
      return { state, sessions: sessions.slice(0, SESSION_CONTAINERS_MAX), free_memory_bytes: free };
    },
    accept: (instructions, enabledTeams) => {
      teams = enabledTeams;
      for (const i of instructions) {
        const key = keyOf(i);
        if ((latest.get(i.session_id) ?? 0) > i.generation || working.has(key) || pending.some((r) => keyOf(r) === key && r.kind !== "step")) continue;
        latest.set(i.session_id, i.generation);
        // 前の世代の止める手順が支度をしていれば、打ち切りの印を置く。置けなければ、支度が終わるのを待ってから新しい指示に進む
        const prep = preparing.get(i.session_id);
        if (prep !== undefined && prep.generation < i.generation) void run(interruptScript(prep.container)).catch(() => undefined);
        working.add(key);
        const before = tails.get(i.session_id) ?? Promise.resolve();
        tails.set(
          i.session_id,
          before.then(() => handle(i)).finally(() => working.delete(key)),
        );
      }
    },
    reports: () => pending,
    sent: (reports) => {
      pending = pending.filter((r) => !reports.includes(r));
    },
    idle: async () => {
      await Promise.all(tails.values());
    },
    busy: () => working.size > 0 || prepared === "running",
    prepareImage: async () => {
      // 済んだ後も、IMAGE_CHECK_MS ごとにイメージの古さを確かめ直す
      if (prepared === "running" || (prepared !== null && now() - prepared.at < (prepared.ok ? IMAGE_CHECK_MS : PREPARE_RETRY_MS))) return;
      prepared = "running";
      try {
        if ((await version()) !== "ready") throw new SessionFailure("docker_unavailable", "");
        await ensureImage();
      } catch {
        prepared = { at: now(), ok: false };
        if (signal?.aborted !== true) deps.onProblem("image_prepare_failed");
        return;
      }
      try {
        await refreshImage();
      } catch {
        // 組み立て直せなくても、今のイメージでセッションを始められる。次に確かめ直すときに試し直す
        if (signal?.aborted !== true) deps.onProblem("image_refresh_failed");
      }
      try {
        // 共通のイメージを組み立て直した後にも続けて打つので、新しい共通のイメージから作り直す
        await prepareProjects();
      } catch {
        // 用意できなくても、始めるセッションが組み立てる。次に確かめ直すときに試し直す
        keptProjects = null;
        if (signal?.aborted !== true) deps.onProblem("project_image_prepare_failed");
      }
      try {
        await pruneImages();
      } catch {
        // 消せなくても、セッションと更新は止めない。次に起き直したときに試し直す
        if (signal?.aborted !== true) deps.onProblem("image_prune_failed");
      } finally {
        prepared = { at: now(), ok: true };
      }
    },
    refreshHooks: (sessions) => {
      for (const { session_id, state } of sessions) {
        const placed = refreshed.get(session_id);
        if (state !== "running") refreshed.delete(session_id);
        else if (placed === undefined) void refreshRunning(session_id);
        else if (placed !== null) void keepHook(session_id, placed);
      }
    },
    keepButlers: (sessions) => {
      for (const { session_id, state } of sessions) {
        if (state !== "running") {
          butlerFailures.delete(session_id);
          // 止まったセッションの印は、再開の手順が消す
          standbys.delete(session_id);
          wakes.delete(session_id);
        } else if (standingBy.has(session_id) || keepingButlers.has(session_id)) continue;
        else if (wakes.has(session_id)) void wakeUp(session_id);
        else void keepButler(session_id);
      }
    },
    standby: (sessionId) => {
      if (standingBy.has(sessionId) || (standbys.get(sessionId) ?? null) !== null) return;
      void enterStandby(sessionId);
    },
    wake: (sessionId) => {
      if (standbys.get(sessionId) === null && !standingBy.has(sessionId)) return;
      wakes.set(sessionId, wakes.get(sessionId) ?? 0);
      if (!standingBy.has(sessionId)) void wakeUp(sessionId);
    },
    placeDocuments: (places, sessions) => {
      for (const { session_id, state } of sessions) {
        const place = places.find((p) => p.session_id === session_id)?.place;
        const text = place === undefined ? "" : JSON.stringify(place);
        if (state !== "running") documentPlaces.delete(session_id);
        else if (documentPlaces.get(session_id) !== text) void placeDocument(session_id, text);
      }
    },
    placeSessionProjects: (projects, sessions) => {
      receivedProjects.clear();
      for (const { session_id, project } of projects) receivedProjects.set(session_id, JSON.stringify(project));
      for (const { session_id, state } of sessions) {
        const text = receivedProjects.get(session_id) ?? "";
        if (state !== "running") placedProjects.delete(session_id);
        else if (placedProjects.get(session_id) !== text) {
          // 始める途中の手順（リポジトリの取得）と重ならないよう、セッションの指示の後に順に打つ
          placedProjects.set(session_id, text);
          const before = tails.get(session_id) ?? Promise.resolve();
          tails.set(
            session_id,
            before.then(async () => void (await placeProject(session_id, text, true))),
          );
        }
      }
    },
    giveSecrets: (wanted, sessions) => {
      const receive = deps.receiveGivenSecrets;
      if (receive === undefined) return;
      for (const { session_id, generation, revision } of wanted) {
        if (!sessions.some((s) => s.session_id === session_id && s.state === "running")) continue;
        if ((givingSecrets.get(session_id) ?? 0) >= revision) continue;
        givingSecrets.set(session_id, revision);
        // 始める途中の手順と重ならないよう、セッションの指示の後に順に打つ
        const before = tails.get(session_id) ?? Promise.resolve();
        tails.set(
          session_id,
          before.then(async () => await giveSecretsTo({ session_id, generation }, revision, receive)),
        );
      }
    },
    placeSessionNumbers: (lists, sessions) => {
      for (const { session_id, state } of sessions) {
        const numbers = lists.find((l) => l.session_id === session_id)?.numbers;
        const text = numbers === undefined ? "" : JSON.stringify(numbers);
        if (state !== "running") numberLists.delete(session_id);
        else if (numberLists.get(session_id) !== text) void placeNumbers(session_id, text);
      }
    },
    cleanup: async () => {
      try {
        await pruneImages();
      } catch {
        if (signal?.aborted !== true) deps.onProblem("image_prune_failed");
      }
    },
    keepCollector: async () => {
      await keepCollector().catch(() => undefined);
    },
    restoreCollector: async () => {
      await ensureCollector().catch(() => deps.onProblem("collector_not_restored"));
    },
    removeCollector: async () => {
      await removeCollector().catch(() => undefined);
    },
    checkSidecars: async () => {
      if (checkingSidecars) return;
      checkingSidecars = true;
      const result = await run(["ps", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=docker`, "--filter", "status=running", "--format", `{{.Label "${LABEL}.session"}}`]).catch(() => null);
      const sessions = result?.code === 0 ? result.stdout.split("\n").filter((line) => line !== "") : [];
      for (const sessionId of sessions) {
        await checkSidecar(sessionId).catch(() => {
          if (signal?.aborted !== true) deps.onProblem("session_sidecar_not_checked");
        });
      }
      checkingSidecars = false;
    },
    authArgs: async (command, build, name, onImage) => {
      const prepared = await prepareAuth(build, onImage);
      if (prepared === null) return null;
      const args = oneOff(prepared.tag, [...(name === undefined ? [] : ["--name", name]), "--interactive", "--cap-drop", "ALL", ...authMounts(prepared.auth)], command);
      refuseUnsafeArgs(args);
      return args;
    },
    settingsArgs: async () => {
      const tag = await presentImage().catch(() => null);
      if (tag === null) return null;
      return (command) => {
        const args = oneOff(tag, ["--interactive", "--cap-drop", "ALL", "--network", "none"], ["settings", command]);
        refuseUnsafeArgs(args);
        return args;
      };
    },
    settingsPullArgs: async () => {
      const prepared = await prepareAuth(false);
      if (prepared === null) return null;
      return (command) => {
        const args = oneOff(prepared.tag, ["--interactive", "--cap-drop", "ALL", ...authMounts(prepared.auth, ["gh"])], command);
        refuseUnsafeArgs(args);
        return args;
      };
    },
    authHoldArgs: async (name, seconds, onImage) => {
      const prepared = await prepareAuth(true, onImage);
      if (prepared === null) throw new SessionFailure("container_failed", "");
      const args = oneOff(prepared.tag, ["--detach", "--name", name, ...labels("shared", AUTH_HOLD_ROLE), "--cap-drop", "ALL", ...authMounts(prepared.auth)], ["hold", String(seconds)]);
      refuseUnsafeArgs(args);
      return args;
    },
    carryArgs: async (sessionId, seconds) => {
      const names = sessionNames(sessionId, machineId);
      const container = await inspectContainer(names.container, sessionId);
      if (container === null || container.running) return null;
      const relay = volume(RELAY_VOLUME, `${RELAY_ROOT}/${sessionId}`, `,volume-subpath=${sessionId},readonly`);
      const args = oneOff(container.image, ["--detach", "--name", names.carry, ...labels(sessionId, "carry"), "--cap-drop", "ALL", "--network", "none", ...volume(names.work, WORK, ",readonly"), ...relay], ["hold", String(seconds)]);
      refuseUnsafeArgs(args);
      return args;
    },
    authExecArgs: (name, command) => ["exec", "--interactive", name, ...SCRIPT, ...command],
    authHolds: async () => {
      const result = await run(["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=${AUTH_HOLD_ROLE}`, "--format", "{{.Names}}"]).catch(() => null);
      if (result === null || result.code !== 0) return null;
      return result.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trim()]));
    },
  };
}
