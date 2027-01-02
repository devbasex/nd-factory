import { createInterface } from "node:readline/promises";
import { execFile, execFileSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { createClock } from "@nd-factory/core/clock";
import { ndApprovalsCommand } from "./approvals-preview.ts";
import { ndSecretCheckCommand } from "./secret-check.ts";
import { ndSecretTransferCommand } from "./secret-transfer-plans.ts";
import { ndAppCommand } from "./local-env/nd-app.ts";
import { ndSessionMessageCommand } from "./session-messages.ts";
import { ndSettingsCommand } from "./setting-plans.ts";
import { ndStorageCommand } from "./storage-asks.ts";
import { sessionDockerfileCommand } from "./session-dockerfile-check.ts";
import { developmentCommand } from "./development-command.ts";
import { onboardingCommand } from "./onboarding-command.ts";
import { collectCommand, collectDevCommand, collectUserCommand, createCollectorContext, createDockerRunner, DEV_RELAY_DIR, RELAY_ROOT, type RunAsUser } from "./collect.ts";
import { createIsolatedDockerRunner } from "./docker-config.ts";
import { finishQuit, type PcStopDeps, QUIT_COMMAND, quitMachine, startMachine, stopMachine } from "./pc-stops.ts";
import { devContainersCommand, devContainersInputCommand } from "./dev-containers.ts";
import { browserPortCommand } from "./browser-port.ts";
import { sessionCarryCommand } from "./session-carry.ts";
import { sessionCarryRestoreCommand } from "./session-carry-restore.ts";
import { editorFilesCommand } from "./editor-files.ts";
import { containerPlace, hookCommand, hookInstallCommand, hookUninstallCommand } from "./hook.ts";
import { deleteRegistration, type RemovalStepsDeps, detachMachine, exportRootOf, finishDetach, REMOVAL_COMMAND } from "./detach.ts";
import { serviceFilePath } from "./own-service.ts";
import { disableService, enableService, installCommand, removeService, restartCommand, restartServiceCommand, uninstallCommand } from "./install.ts";
import { initCommand } from "./keys.ts";
import { ndBrowserCommand } from "./nd-browser.ts";
import { ndDiagnoseCommand } from "./diagnosis.ts";
import { ndFeatureUsageCommand } from "./feature-usage.ts";
import { ndReportIssueCommand } from "./report-issue.ts";
import { loadSigner } from "./keystore.ts";
import { registerCommand } from "./register.ts";
import { runCommand } from "./run.ts";
import { endForRestart, EXIT_RESTART, WATCH_COMMAND, WATCH_RELOAD, watchUpdate } from "./runtime-update.ts";
import { setupCommand } from "./setup.ts";
import { ndDocCommand } from "./shared-documents.ts";
import { diagnoseCommand } from "./pc-diagnosis.ts";
import { readState, sleep, stateDir } from "./state.ts";
import { statuslineCommand } from "./statusline.ts";
import { createReserve } from "./storage-reserve.ts";
import { pcOsOf } from "./storage-target.ts";
import { createOsNotifier } from "./os-notice.ts";
import { startPowerWatch } from "./power-watch.ts";
import { createCommandRunner, createStreamRunner } from "./command.ts";
import { confirmServiceReached, pauseCommand, resumeCommand, statusCommand } from "./status.ts";
import type { ExecResult, Io } from "./io.ts";

// 終了コード: 0 正常・1 手元で直せる失敗・2 入力の形の誤り・3 登録し直しが要る・4 更新が要る・5 新しい版に入れ替えたので起こし直す
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

// esbuild の define が、コミットの時刻から決めたバージョンを入れる（scripts/bundle.ts）。束ねない実行（テスト）では仮の値
declare const __ND_RUNTIME_VERSION__: string | undefined;
export const ND_RUNTIME_VERSION = typeof __ND_RUNTIME_VERSION__ === "string" ? __ND_RUNTIME_VERSION__ : "0.0.0-dev";

const USAGE = `使い方: node nd-runtime.mjs <コマンド>
  setup --api <URL> --code <登録コード> [--distribution-key <フィンガープリント>] [--name <名前>] [--key-storage file]
                                             フロントに出たコマンド 1 つで、端末キー・登録・常駐サービスまでを終える
                                             （--key-storage file は端末キーをファイルに置く。画面ログインの無い常駐で使うとき）
  init [--new-key [--force]] [--key-storage file]
                                             端末キーを OS のキーの保管庫に作成する（--key-storage file はファイルに置く）
  register --api <URL> [--distribution-key <フィンガープリント>] [--yes]
                                             登録トークンを標準入力で受け、最初のハートビートを送る
  run                                        常駐して、コンテナの中の会話をフロントへ送る（常駐サービスが実行する）
  status [--json]                            登録・常駐・送信の一時停止・セッション・収集コンテナの状態を出す
  diagnose                                   サービスに接続できない原因と直し方を出す（読むだけで、名前とパスは出さない。出力はセッションへ渡せる）
  pause                                      PC 全体で会話を送るのを止める（ハートビートだけを送る。セッションは動き続ける。止めるには stop）
  resume                                     送るのを再開する（止めていた間の会話は送らない）
  stop [--now]                               このPC を休ませる。全セッションを区切りまで進めてから止め、nd-factory のコンテナをすべて止める
                                             （--now は区切りと Git の書き込みを待たずに今すぐ止める）
  quit [--now]                               nd-factory を終了する。stop と同じに止めた後、常駐サービスも止め、PC の起動で起きないようにする
  detach                                     このPC を切り離す。stop と同じに止め、残っている変更を push するか書き出すか捨てるかを選んでから、
                                             PC の登録を解除し、nd-factory のコンテナ・ボリューム・ログイン・常駐サービス・端末キーを PC から削除する
  start                                      休ませた PC と、終了した nd-factory を戻す
  restart                                    動いているセッションを止めずに、常駐サービスだけを再起動する
  install [--yes]                            常駐サービスとしてインストールする。前のバージョンが PC に追加した hook はアンインストールする
  uninstall [--yes] [--purge]                常駐サービスをアンインストールする（--purge は状態ディレクトリも削除する）
  dev-containers [add <名前>]                 自分で作成したコンテナのうちフロントに出すものと、出さないコンテナを理由と一緒に出す（コンテナの中も確認し直す）
                                             （add は、自分のものと確認できないコンテナを自分のコンテナとして追加する）
  dev-containers input <on|off>              自分で作成したコンテナの会話への、フロントからの送信と回答を許可する・止める（既定は off）
  hook-install                               セッションのコンテナの中で、Claude Code の hook と statusLine をインストールする（これから始める会話をフロントと連携する）
  hook-uninstall                             Claude Code の hook と statusLine をアンインストールする
  hook [wait]                                会話の様子を nd ランタイムへ知らせ、フロントからの回答とメッセージを受け取る（Claude Code の hook が実行する）
  statusline                                 モデル・使用率・料金を端末に 1 行で出し、フロントへ送るファイルに書く（Claude Code の statusLine が実行する）
  nd-doc                                     コンテナの中で、共有文書を公開・取得・一覧・削除する（コンテナの中の nd-doc が実行する）
  nd-approvals                               コンテナの中で、nd ランタイムがフロントへ送る承認の行を 1 行ずつ出す（コンテナの中の nd-approvals が実行する）
  nd-approvals answer|escalate|withdraw      コンテナの中で、オーガナイザーがワーカーとレフェリーの依頼を捌く（自分で回答する・人へ出す・取り下げる）
  nd-approvals stats [--days <日数>]          コンテナの中で、捌きの控えから捌きの数・人へ出した数・期限切れの数・頼み 1 つあたりの費用を出す
  nd-secret-transfer scan|candidates|plan     「ndf-home」のコンテナの中で、PC の認証情報の候補を読み、選んだものをシークレットに登録する（ミッションのセッションのほかでは、確定をブラウザーで本人が行う）
  nd-settings show|plan|hold                 セッションのコンテナの中で、今の設定を読み、本人が確定する変更の案を出し、登録する値を預ける（確定はブラウザーで本人が行う）
  nd-session-message S<番号> --name <名前>    セッションのコンテナの中で、標準入力の文を、別のセッションのオーガナイザーへ送る
  nd-session-message --status <ID>            セッションのコンテナの中で、別のセッションへ送った指示が渡ったかを出す
  nd-feature-usage [<ファイル>]               セッションのコンテナの中で、機能の使われ方を出し、使われ方の少ない機能の名前をファイルに書く（SaaS オーナーの PC だけ）
  nd-report-issue [--check] --repo <owner/name> --title <タイトル>
                                             セッションのコンテナの中で、標準入力の本文に会話の中身・名前・シークレットが無いことを検査してから起票する（--check は検査だけを行う）
  nd-diagnose logs|status|cpu                セッションのコンテナの中で、そのセッションを動かしている PC の nd ランタイムのログと状態・CPU の使い方を読む
  nd-app up|status|open|stop|remove          セッションのコンテナの中で、プロジェクトの検証環境を PC の Docker に立ち上げる・状態を読む・URL を出す・止める・データも消す
  nd-browser connect|status|close            セッションのコンテナの中で、利用者の PC の Chrome への接続を頼む・接続先の URL を出す・切る（接続の許可は本人がブラウザーで行う）
  nd-storage removed|kept <候補> --reason <理由>
                                             コンテナの中で、オーガナイザーがストレージの片付けの依頼に、消したもの・残したものを返す
  session-dockerfile [<ファイル>]             コンテナの中で、プロジェクトの Dockerfile（既定は .ndf/session.Dockerfile）に、組み立ての前と同じ守りの検査を掛ける
  onboarding start|next|answer|finish|repository|draft|learn|begin  ミッションのセッションのコンテナの中で、オンボーディングの回答を requirements.md に書き、次の質問を出す。repository は非公開のリポジトリを 1 つだけ作成する。draft は要件の案をカードに、learn は学ぶ質問をカードに出し、begin は、カードの「作り始める」が押された要件で、最初の Issue と開発のセッションを 1 つずつ作成する
  development start|repository|next|progress  ミッションのセッションのコンテナの中で、会話でまとめたことを新しいプロジェクトへ渡して開発を始める。start は渡したものの記録を作り、repository は使うリポジトリを 1 つに決め、next は人の操作を待つ所まで進め、progress は今の進みをカードに出す
  editor-files <作業場所>                     コンテナの中で、主リポジトリの作業場所とサブリポジトリの clone の、エディターのファイルの操作を標準入出力で受ける（nd ランタイムが docker exec で実行する）
  browser-port <接続の ID>                    コンテナの中で、PC の Chrome と接続する CDP の口を開く（nd ランタイムが docker exec で実行する）
  session-carry <コピーの事実>                一時のコンテナの中で、再開用のコピーの中身をまとめる（nd ランタイムが docker exec で実行する）
  session-carry-restore <受け取る分>          コンテナの中で、標準入力で受けた再開用のコピーを作業場所へ戻す（nd ランタイムが docker exec で実行する）
  collect                                    収集コンテナの中で、コンテナの会話を集める（nd ランタイムが docker exec で実行する）
  --version                                  バージョンを出す`;

export type MainDeps = {
  /** 本物の `Io` の代わりに使う（テスト） */
  io?: Io;
  /** 動いているユーザーの ID の代わりに使う（テスト） */
  uid?: number;
  /** `collect` と hook が使う名前つきボリュームの場所（既定 `/nd-relay`。テスト） */
  relayRoot?: string;
  /** `collect` の標準出力（既定 `process.stdout`。テスト） */
  stdout?: Writable;
};

/** コマンドを振り分け、終了コードを返す。`collect`・hook・statusline のほかは、root で動いていれば止める */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, deps: MainDeps = {}): Promise<number> {
  const io = deps.io ?? createIo(env);
  const [command, ...rest] = argv;

  const unchecked = command === undefined ? undefined : UNCHECKED.get(command);
  if (unchecked !== undefined) return await unchecked(rest, io, deps);
  if (!(await rootAllowed(command, io, deps)) && (deps.uid ?? process.getuid?.()) === 0) {
    io.err("root（sudo）では動かしません。自分の OS ユーザーで、sudo を付けずに実行してください");
    return EXIT_USAGE;
  }

  const run = command === undefined ? undefined : COMMANDS.get(command);
  try {
    if (command === undefined || run === undefined) {
      io.err(command === undefined ? "コマンドを指定してください" : `未対応のコマンドです: ${command}`);
      io.err(USAGE);
      return EXIT_USAGE;
    }
    return await run(rest, io, deps);
  } catch (error) {
    io.err(`失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
}

/** 1 つのコマンド。`rest` はコマンドの後の引数 */
type Command = (rest: readonly string[], io: Io, deps: MainDeps) => Promise<number>;

/** root で動いていても止めないコマンドか。コンテナの中では、root で Claude Code を動かすことがある */
async function rootAllowed(command: string | undefined, io: Io, deps: MainDeps): Promise<boolean> {
  if (command === "collect") return true;
  const isHookSetup = command === "hook-install" || command === "hook-uninstall";
  return isHookSetup && (await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT)) !== null;
}

/** 引数の形も root かどうかも見ずに振り分けるコマンド。hook・statusline は会話を止めないよう、失敗の文も足さない */
const UNCHECKED = new Map<string, Command>([
  [
    "--version",
    async (_rest, io) => {
      io.out(ND_RUNTIME_VERSION);
      return 0;
    },
  ],
  [
    "hook",
    async (rest, io, deps) => {
      const startedMs = Math.floor(performance.timeOrigin);
      return await withStopSignal((signal) => hookCommand(io, deps.relayRoot, signal, { wait: rest[0] === "wait", startedMs }));
    },
  ],
  ["statusline", async (rest, io, deps) => await statuslineCommand(io, deps.relayRoot, rest)],
]);

const stateDirOf = (io: Io): string => stateDir(io.platform, io.env, io.home);

/** 引数を受けないコマンド。余計な引数があれば使い方を出して止める */
const noArgs =
  (run: (io: Io, deps: MainDeps) => Promise<number>): Command =>
  async (rest, io, deps) =>
    parseOrNull(rest, {}, io) === null ? EXIT_USAGE : await run(io, deps);

/** `stop` と `quit`。どちらも `--now` で、区切りと Git の書き込みを待たずに止める */
const stopping =
  (stop: (deps: PcStopDeps, opts: { force: boolean }) => Promise<number>): Command =>
  async (rest, io) => {
    const args = parseOrNull(rest, { now: { type: "boolean" } }, io);
    if (args === null) return EXIT_USAGE;
    const deps = await pcStopDepsOrNull(io);
    return deps === null ? EXIT_FAILURE : await stop(deps, { force: args.now === true });
  };

/** `--version`・`hook`・`statusline` のほかのコマンドの振り分け。root で動いていないかは、振り分けの前に確かめる */
const COMMANDS = new Map<string, Command>([
  [
    "collect",
    async (rest, io, deps) => {
      // 収集コンテナの中で docker exec から root で呼ばれる。状態ディレクトリ・端末キー・token に触れない
      // `--dev` はフロントから表示を始めた開発コンテナの中で root で、`--user-root` はそこから Claude Code の利用者で呼ばれる（使い方には出さない）
      const args = parseOrNull(rest, { dev: { type: "boolean" }, "user-root": { type: "string" } }, io);
      if (args === null) return EXIT_USAGE;
      const stdout = deps.stdout ?? process.stdout;
      if (args.dev === true) return await collectDevCommand(join(dirname(io.scriptPath), DEV_RELAY_DIR), io.stdin, stdout, runAsUser(io));
      if (args["user-root"] !== undefined) return await collectUserCommand(args["user-root"], io.stdin, stdout);
      const root = deps.relayRoot ?? RELAY_ROOT;
      const info = await stat(root).catch(() => null);
      if (info === null || !info.isDirectory()) {
        io.err(`名前つきボリューム nd-relay が ${root} にマウントされていません`);
        return EXIT_USAGE;
      }
      return await collectCommand(root, io.stdin, stdout);
    },
  ],
  [
    "install",
    async (rest, io) => {
      const args = parseOrNull(rest, { yes: { type: "boolean" } }, io);
      if (args === null) return EXIT_USAGE;
      // 起こし直した常駐から要求が届くまで確かめる（#1129）
      return await installCommand({ yes: args.yes === true }, io, {
        confirmReached: (dir, sinceMs) => confirmServiceReached(dir, sinceMs, io),
      });
    },
  ],
  [
    "uninstall",
    async (rest, io) => {
      const args = parseOrNull(rest, { yes: { type: "boolean" }, purge: { type: "boolean" } }, io);
      if (args === null) return EXIT_USAGE;
      return await uninstallCommand({ yes: args.yes === true, purge: args.purge === true }, io);
    },
  ],
  [
    "init",
    async (rest, io) => {
      const args = parseOrNull(rest, { "new-key": { type: "boolean" }, force: { type: "boolean" }, "key-storage": { type: "string" } }, io);
      if (args === null) return EXIT_USAGE;
      if (args.force === true && args["new-key"] !== true) {
        io.err("--force は --new-key と一緒に使います");
        return EXIT_USAGE;
      }
      const keyStorage = keyStorageOrNull(args["key-storage"], io);
      if (keyStorage === null) return EXIT_USAGE;
      return await initCommand(stateDirOf(io), { newKey: args["new-key"] === true, force: args.force === true, ...keyStorage }, io);
    },
  ],
  [
    "register",
    async (rest, io) => {
      const args = parseOrNull(rest, { api: { type: "string" }, "distribution-key": { type: "string" }, yes: { type: "boolean" } }, io);
      if (args === null) return EXIT_USAGE;
      if (args.api === undefined) {
        io.err("--api で接続先を指定してください");
        return EXIT_USAGE;
      }
      const distributionKey = args["distribution-key"];
      return await registerCommand(stateDirOf(io), { api: args.api, yes: args.yes === true, ...(distributionKey === undefined ? {} : { distributionKey }) }, io, {
        version: ND_RUNTIME_VERSION,
      });
    },
  ],
  [
    "setup",
    async (rest, io) => {
      const args = parseOrNull(rest, { api: { type: "string" }, code: { type: "string" }, "distribution-key": { type: "string" }, name: { type: "string" }, "key-storage": { type: "string" } }, io);
      if (args === null) return EXIT_USAGE;
      if (args.api === undefined || args.code === undefined) {
        io.err("--api と --code を指定してください。フロントのコマンドをそのままコピーしてください");
        return EXIT_USAGE;
      }
      const keyStorage = keyStorageOrNull(args["key-storage"], io);
      if (keyStorage === null) return EXIT_USAGE;
      const distributionKey = args["distribution-key"];
      return await setupCommand(
        stateDirOf(io),
        { api: args.api, code: args.code, name: args.name ?? hostname(), ...(distributionKey === undefined ? {} : { distributionKey }), ...keyStorage },
        io,
        { version: ND_RUNTIME_VERSION },
      );
    },
  ],
  [
    "run",
    noArgs(async (io) => {
      const os = await pcOsOf(io.platform);
      const code = await withStopSignal((signal) =>
        runCommand(stateDirOf(io), io, {
          version: ND_RUNTIME_VERSION,
          signal,
          // PC の OS の通知と、スリープ・シャットダウンの見張り（disk-space.md の「PC の OS の通知」「連絡が途絶えたとき」）
          osNotice: createOsNotifier(os, (command) => createCommandRunner(command)),
          powerWatch: (watch) => startPowerWatch({ ...watch, os, streamOf: createStreamRunner, now: createClock().epochMs }),
        }),
      );
      if (code === EXIT_RESTART) endForRestart();
      return code;
    }),
  ],
  // 更新が自分で起こす（使い方には出さない）
  [WATCH_COMMAND, async (rest, io) => await watchUpdate(stateDirOf(io), io, sleep, rest.includes(WATCH_RELOAD))],
  [
    "status",
    async (rest, io) => {
      const args = parseOrNull(rest, { json: { type: "boolean" } }, io);
      if (args === null) return EXIT_USAGE;
      return await statusCommand(stateDirOf(io), { json: args.json === true }, io);
    },
  ],
  ["diagnose", noArgs(async (io) => await diagnoseCommand(stateDirOf(io), io))],
  ["stop", stopping(stopMachine)],
  ["quit", stopping(quitMachine)],
  // フロントからの終了で、常駐が終わる前に自分で起こす（使い方には出さない）
  [
    QUIT_COMMAND,
    noArgs(async (io) => {
      const deps = await pcStopDepsOrNull(io);
      return deps === null ? EXIT_FAILURE : await finishQuit(deps, createOsNotifier(await pcOsOf(io.platform), (command) => createCommandRunner(command)));
    }),
  ],
  [
    "detach",
    noArgs(async (io) => {
      const deps = await pcStopDepsOrNull(io);
      if (deps === null) return EXIT_FAILURE;
      return await detachMachine({ ...deps, ...removalDeps(io, deps.dir), interactive: io.interactive, ask: io.ask, exportRoot: exportRootOf(io.home), pcName: hostname() });
    }),
  ],
  // フロントからの切り離しで、常駐が終わる前に自分で起こす（使い方には出さない）
  [
    REMOVAL_COMMAND,
    noArgs(async (io) => {
      const deps = await pcStopDepsOrNull(io);
      if (deps === null) return EXIT_FAILURE;
      const notify = createOsNotifier(await pcOsOf(io.platform), (command) => createCommandRunner(command));
      return await finishDetach({ ...deps, ...removalDeps(io, deps.dir), exportRoot: exportRootOf(io.home), notify, restartService: async () => await io.exec(...restartCommand(io.platform, io.uid)) });
    }),
  ],
  [
    "start",
    noArgs(async (io) => {
      const deps = await pcStopDepsOrNull(io);
      return deps === null ? EXIT_FAILURE : await startMachine(deps);
    }),
  ],
  [
    "restart",
    noArgs(async (io) => {
      const restartedFrom = createClock().epochMs();
      // Ctrl+C を受けても、置いた印を消してから終わる
      const code = await withStopSignal(async () => await restartServiceCommand(io));
      if (code !== 0) return code;
      return (await confirmServiceReached(stateDirOf(io), restartedFrom, io)) ? 0 : EXIT_FAILURE;
    }),
  ],
  ["pause", noArgs(async (io) => await pauseCommand(stateDirOf(io), io))],
  ["resume", noArgs(async (io) => await resumeCommand(stateDirOf(io), io))],
  [
    "dev-containers",
    async (rest, io) => {
      if (rest[0] === "input" && rest.length === 2 && (rest[1] === "on" || rest[1] === "off")) {
        return await devContainersInputCommand(stateDirOf(io), rest[1] === "on", io);
      }
      const add = rest[0] === "add" ? rest[1] : null;
      if (add === undefined || rest.length !== (add === null ? 0 : 2)) {
        io.err("dev-containers か dev-containers add <名前> か dev-containers input <on|off> の形で実行してください");
        return EXIT_USAGE;
      }
      return await devContainersCommand(stateDirOf(io), add, io);
    },
  ],
  ["nd-doc", async (rest, io) => await ndDocCommand(rest, io)],
  ["nd-approvals", async (rest, io, deps) => await ndApprovalsCommand(rest, io, undefined, deps.relayRoot)],
  ["nd-secret-transfer", async (rest, io, deps) => await ndSecretTransferCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  ["nd-settings", async (rest, io, deps) => await ndSettingsCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  ["nd-secret-check", async (rest, io) => await ndSecretCheckCommand(rest, io)],
  ["nd-session-message", async (rest, io, deps) => await ndSessionMessageCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  ["nd-feature-usage", async (rest, io, deps) => await ndFeatureUsageCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  ["nd-report-issue", async (rest, io, deps) => await ndReportIssueCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  ["nd-diagnose", async (rest, io, deps) => await ndDiagnoseCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  ["nd-app", async (rest, io, deps) => await ndAppCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  ["nd-browser", async (rest, io, deps) => await ndBrowserCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  ["nd-storage", async (rest, io, deps) => await ndStorageCommand(rest, io, deps.relayRoot === undefined ? {} : { relayRoot: deps.relayRoot })],
  [
    "session-dockerfile",
    async (rest, io) => {
      if (rest.length > 1) {
        io.err("session-dockerfile か session-dockerfile <ファイル> の形で実行してください");
        return EXIT_USAGE;
      }
      return await sessionDockerfileCommand(rest[0], io);
    },
  ],
  ["onboarding", async (rest, io) => await onboardingCommand(rest, io)],
  ["development", async (rest, io) => await developmentCommand(rest, io)],
  [
    "editor-files",
    async (rest, io, deps) => {
      const [root] = rest;
      if (root === undefined || rest.length !== 1) {
        io.err("editor-files <作業場所> の形で実行してください");
        return EXIT_USAGE;
      }
      return await editorFilesCommand(root, process.stdin, deps.stdout ?? process.stdout);
    },
  ],
  [
    "browser-port",
    async (rest, io, deps) => {
      const [connectionId] = rest;
      if (connectionId === undefined || rest.length !== 1) {
        io.err("browser-port <接続の ID> の形で実行してください");
        return EXIT_USAGE;
      }
      return await browserPortCommand(connectionId, io.stdin, deps.stdout ?? process.stdout);
    },
  ],
  [
    "session-carry",
    async (rest, io, deps) => {
      const [facts] = rest;
      if (facts === undefined || rest.length !== 1) {
        io.err("session-carry <コピーの事実の JSON> の形で実行してください");
        return EXIT_USAGE;
      }
      return await sessionCarryCommand(facts, { work: "/work", relayRoot: deps.relayRoot ?? RELAY_ROOT }, io.out);
    },
  ],
  [
    "session-carry-restore",
    async (rest, io, deps) => {
      const [request] = rest;
      if (request === undefined || rest.length !== 1) {
        io.err("session-carry-restore <受け取る分の JSON> の形で実行してください");
        return EXIT_USAGE;
      }
      return await sessionCarryRestoreCommand(request, { work: "/work", relayRoot: deps.relayRoot ?? RELAY_ROOT }, io.stdin, io.out);
    },
  ],
  ["hook-install", noArgs(async (io, deps) => await hookInstallCommand(io, deps.relayRoot))],
  ["hook-uninstall", noArgs(async (io, deps) => await hookUninstallCommand(io, deps.relayRoot))],
]);

/** `stop`・`quit`・`start`・`detach` が使う部品。登録していなければ理由を出して null。Docker は、常駐がセッションに使うのと同じ専用の設定で打つ */
async function pcStopDepsOrNull(io: Io): Promise<PcStopDeps | null> {
  const dir = stateDirOf(io);
  const machineId = (await readState(dir))?.machine_id;
  if (machineId === undefined) {
    io.err("まだ登録していません。init と register を実行してください");
    return null;
  }
  const clock = createClock();
  const collectorName = createCollectorContext(createDockerRunner(), io.env, join(dir, "nd-runtime.mjs")).name;
  return { dir, machineId, collectorName, docker: createIsolatedDockerRunner(dir, io.env, io.home), reserveReady: createReserve({ dir }).verified, disableService: async () => await disableService(io), enableService: async () => await enableService(io), out: io.out, now: clock.epochMs, wait: sleep };
}

/** `detach` と、残りを消すプロセスが、PC から消すのに使う部品 */
function removalDeps(io: Io, dir: string): Pick<RemovalStepsDeps, "reserve" | "serviceFile" | "removeService" | "deleteRegistration"> {
  return {
    reserve: createReserve({ dir }),
    serviceFile: serviceFilePath(io),
    removeService: async () => await removeService(io, dir),
    deleteRegistration: async () => {
      const keyStorage = (await readState(dir))?.key_storage;
      return keyStorage !== undefined && (await deleteRegistration({ dir, version: ND_RUNTIME_VERSION, signer: loadSigner(keyStorage, dir, {}) }, sleep));
    },
  };
}

/** SIGINT・SIGTERM で、後始末をしてから終わらせる（`run` はロックを解いて WebSocket を閉じ、hook は問いを閉じる）。`run` は、合図の種類（signal.reason）で OS の終了を見分ける */
async function withStopSignal(run: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const abort = new AbortController();
  const stop = (name: NodeJS.Signals): void => abort.abort(name);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await run(abort.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

/** 利用者 1 人分の読み出しの出力の上限。本文は 1 回 1 MB までで、残りは会話の一覧 */
const USER_OUTPUT_MAX_BYTES = 64 * 1_048_576;

/** 同じ配布物を、別の利用者で動かす */
const runAsUser =
  (io: Io): RunAsUser =>
  ({ uid, gid }, root, input) =>
    execFileSync(io.execPath, [io.scriptPath, "collect", "--user-root", root], { uid, gid, input, encoding: "utf8", maxBuffer: USER_OUTPUT_MAX_BYTES });

/** `--key-storage` の値。選べるのは `file` だけ（OS の鍵の保管庫は、省いたときに使えるものを選ぶ）。誤りなら理由を出して null */
function keyStorageOrNull(value: string | undefined, io: Io): { keyStorage?: "file" } | null {
  if (value === undefined) return {};
  if (value === "file") return { keyStorage: "file" };
  io.err("--key-storage に指定できるのは file だけです");
  return null;
}

function parseOrNull<T extends Record<string, { type: "boolean" | "string" }>>(
  args: readonly string[],
  options: T,
  io: Io,
) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: false, strict: true }).values;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    io.err(USAGE);
    return null;
  }
}

/** 本物の `Io`。標準入出力と子プロセスを使う */
function createIo(env: NodeJS.ProcessEnv): Io {
  return {
    platform: process.platform,
    env,
    home: homedir(),
    uid: process.getuid?.() ?? -1,
    stdin: process.stdin,
    interactive: process.stdin.isTTY === true,
    execPath: process.execPath,
    nodePath: isAbsolute(process.argv0) ? process.argv0 : process.execPath,
    scriptPath: process.argv[1] ?? "",
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    ask: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    exec: (command, args) =>
      new Promise<ExecResult>((resolve, reject) => {
        execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
          const output = `${stdout}${stderr}`;
          if (error === null) return resolve({ code: 0, output });
          // 起動できない（コマンドが無い）ときは投げ、終了コードを持って終わったときは結果で返す
          if (typeof error.code === "number") return resolve({ code: error.code, output });
          reject(error);
        });
      }),
  };
}
