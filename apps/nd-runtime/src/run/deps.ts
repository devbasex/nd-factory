import type { DpopSigner } from "@nd-factory/core/dpop";
import type { CollectorContext } from "../collect.ts";
import type { CommandRunner, StreamRunner } from "../command.ts";
import type { EditorExec, EditorLinkDeps } from "../editor.ts";
import type { Io } from "../io.ts";
import type { KeyDeps } from "../keystore.ts";
import type { RuntimeLogger } from "../logs.ts";
import type { OsNotifier } from "../os-notice.ts";
import type { PowerWatchDeps } from "../power-watch.ts";
import type { RuntimeUpdaterDeps } from "../runtime-update.ts";
import type { ShellReader } from "../secret-read.ts";
import type { ReserveKeeper, ReserveKeeperDeps } from "../storage-recovery.ts";

// `run` の外から渡すもの（`main` とテストが差し替える）

export type RunDeps = KeyDeps & {
  /** 自分の版（ヘッダ `ND-Runtime-Version` の値） */
  version: string;
  /** 止める合図（`main` が作る）。`reason` が SIGTERM なら、OS の終了とみてセッションを止める */
  signal?: AbortSignal;
  /** 署名器（既定は状態の保管庫から読む） */
  signer?: DpopSigner;
  fetch?: typeof fetch;
  nowMs?: () => number;
  /** 待ち。テストは時計を進めて即座に返す。`signal` が止まったら、もう使わない待ちなので片付ける（戻り値の Promise は解かなくてよい） */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** WebSocket の ping の間隔（テスト用） */
  pingMs?: number;
  /** WebSocket の pong を待つ時間（テスト用） */
  pongTimeoutMs?: number;
  /** 収集コンテナとのやり取り（既定は `docker` のコマンドを打つ。テストは偽の実行器で差し替える） */
  collector?: CollectorContext;
  /** ログの書き手（既定は状態ディレクトリの `logs/` へ書く `openLog`） */
  logger?: RuntimeLogger;
  /** NDF の認証のデバイスの形のログインで、出力を読みながら `docker` を打つ実行器（テストは差し替える） */
  dockerStream?: StreamRunner;
  /** セッションのコンテナとイメージを扱う `docker` の実行器（既定は、利用者の認証情報を読まない専用の設定で打つ。`collector` を差し替えたテストは、その実行器を使う） */
  sessionDocker?: CommandRunner;
  /** macOS で、使っている `Docker.raw` を探す `ps`（テストは差し替える） */
  storagePs?: CommandRunner;
  /** 更新の見張りを切り離して起こす（テストは差し替える） */
  updateWatch?: RuntimeUpdaterDeps["watch"];
  /** 切り離しの残りを消すプロセスを起こす（既定は、常駐の終了に巻き込まれない別のプロセス。テストは差し替える） */
  startRemoval?: (io: Pick<Io, "execPath" | "scriptPath">) => void;
  /** フロントからの終了で、常駐サービスを止めるプロセスを起こす（既定は、常駐の終了に巻き込まれない別のプロセス。テストは差し替える） */
  startQuit?: (io: Pick<Io, "execPath" | "scriptPath">) => void;
  /** 今動いている Node.js と束ねた同梱の版（テストが差し替える。#1718） */
  node?: RuntimeUpdaterDeps["node"];
  /** セッションのエディターと、nd ランタイムのコンテナの docker exec -i を打つ（既定は、セッションのコンテナと同じ専用の設定で打つ。テストは差し替える） */
  editorExec?: (args: readonly string[]) => Promise<EditorExec>;
  /** セッションのエディターの中継へつなぐ（テストは差し替える） */
  editorConnect?: EditorLinkDeps["connect"];
  /** PC から転送で、確定した環境変数の値をログインのシェルで読む（既定は $SHELL を 1 回起こす。テストは差し替える） */
  secretShell?: ShellReader;
  /** 予備タンクの見張りと Docker の復旧（既定は PC 本体に予備タンクを置く。テストは差し替える） */
  reserveKeeper?: ReserveKeeper | ((deps: ReserveKeeperDeps) => ReserveKeeper);
  /** PC の OS の通知を出す（disk-space.md の「PC の OS の通知」。`main` が OS の標準のコマンドで出すものを渡す）。無ければ出さず、出せなかったと残す */
  osNotice?: OsNotifier;
  /**
   * スリープとシャットダウンの見張りを始め、止める関数を返す（disk-space.md の「連絡が途絶えたとき」。`main` が OS の標準の仕組みで受けるものを渡す）。
   * 渡したときは、止める合図の後にも、シャットダウンを理由にした最後のハートビートを 1 回送る
   */
  powerWatch?: (watch: Pick<PowerWatchDeps, "onEvent" | "onSlept" | "logger">) => () => void;
};
