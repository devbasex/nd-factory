import { spawn } from "node:child_process";

export type CommandResult = { code: number; stdout: string; stderr: string };
type CommandOptions = {
  input?: string;
  timeoutMs?: number;
  /** 打つ作業ディレクトリ */
  cwd?: string;
  /** 止める合図。来たら子プロセスを止めて投げる */
  signal?: AbortSignal;
  /**
   * 標準出力と標準エラーが、この長さ（ミリ秒）進まなければ打ち切る。
   * 指定したときは子を自分のプロセスグループで起こし、打ち切るときは子の子（docker の plugin と credential helper など）までまとめて止める
   */
  idleMs?: number;
  /** 標準出力と標準エラーのかたまりを、出るたびに受ける（イメージの組み立ての進み具合） */
  onOutput?: (text: string) => void;
  /**
   * 標準出力のかたまりを、溜めずに出るたびに受ける。結果の `stdout` は空になる。
   * もう要らなければ false を返す。子プロセスを止め、続きを読まずに終了コード 0 の結果で終わる
   */
  takeStdout?: (chunk: Buffer) => boolean;
};

/**
 * 決まったコマンドを引数で打つ。終了コードを持って終わったときは結果で返し、起動できない（コマンドが無い）・打ち切ったときだけ投げる。
 * 投げる値は、コマンドが無ければ `code: "ENOENT"`、打ち切りなら `code: "ETIMEDOUT"`、出力が進まずに打ち切ったなら `code: "EIDLE"`、止める合図なら `code: "ABORT_ERR"` を持つ
 */
export type CommandRunner = (args: readonly string[], opts?: CommandOptions) => Promise<CommandResult>;

/** 本物の実行器。`env` を渡すと、子の環境変数をその値にする */
export function createCommandRunner(command: string, env?: NodeJS.ProcessEnv): CommandRunner {
  return (args, opts = {}) =>
    new Promise<CommandResult>((resolve, reject) => {
      const group = opts.idleMs !== undefined;
      const child = spawn(command, [...args], { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], detached: group, ...(env === undefined ? {} : { env }) });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let settled = false;
      const settle = (done: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(idle);
        opts.signal?.removeEventListener("abort", onAbort);
        done();
      };
      const stopChild = (): void => {
        killChild();
        // 孫のプロセスが残っても、出力のパイプでこのプロセスの終わりを待たせない
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      };
      const giveUp = (message: string, code: string): void =>
        settle(() => {
          stopChild();
          reject(Object.assign(new Error(message), { code }));
        });
      const killChild = (): void => {
        if (group && child.pid !== undefined) {
          try {
            // 負の番号はプロセスグループ。子が起こしたプロセスまで止める
            process.kill(-child.pid, "SIGKILL");
            return;
          } catch {
            // グループが既に無い。子だけを止める
          }
        }
        child.kill("SIGKILL");
      };
      const onAbort = (): void => giveUp(`${command} を止めました`, "ABORT_ERR");
      const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => giveUp(`${command} が時間内に終わりませんでした`, "ETIMEDOUT"), opts.timeoutMs);
      let idle: NodeJS.Timeout | undefined;
      const { idleMs } = opts;
      const watch = (): void => {
        if (idleMs === undefined || settled) return;
        clearTimeout(idle);
        idle = setTimeout(() => giveUp(`${command} の出力が ${idleMs / 1000} 秒進みませんでした`, "EIDLE"), idleMs);
      };
      watch();
      child.stdout.on("data", (chunk: Buffer) => {
        opts.onOutput?.(chunk.toString("utf8"));
        if (opts.takeStdout === undefined) out.push(chunk);
        else if (!opts.takeStdout(chunk)) {
          settle(() => {
            stopChild();
            resolve({ code: 0, stdout: "", stderr: Buffer.concat(err).toString("utf8") });
          });
        }
        watch();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err.push(chunk);
        opts.onOutput?.(chunk.toString("utf8"));
        watch();
      });
      child.on("error", (error) => settle(() => reject(error)));
      child.on("close", (code) =>
        settle(() => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") })),
      );
      child.stdin.on("error", () => undefined);
      child.stdin.end(opts.input ?? "");
      if (opts.signal?.aborted === true) onAbort();
      else opts.signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** 出力を読みながら、後から標準入力へ書ける子プロセス（NDF の認証のデバイスの形のログイン） */
export type StreamProcess = {
  /** 標準出力と標準エラーのかたまりを受ける */
  onOutput(listener: (text: string) => void): void;
  write(text: string): void;
  kill(): void;
  /** 終了コード。起動できなければ投げる（コマンドが無ければ `code: "ENOENT"`） */
  readonly exited: Promise<number>;
};
export type StreamRunner = (args: readonly string[]) => StreamProcess;

/** 本物の実行器 */
export function createStreamRunner(command: string): StreamRunner {
  return (args) => {
    const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    const listeners: ((text: string) => void)[] = [];
    const emit = (chunk: Buffer): void => {
      for (const listener of listeners) listener(chunk.toString("utf8"));
    };
    child.stdout.on("data", emit);
    child.stderr.on("data", emit);
    child.stdin.on("error", () => undefined);
    const exited = new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    return {
      onOutput: (listener) => listeners.push(listener),
      write: (text) => child.stdin.write(text),
      kill: () => child.kill("SIGKILL"),
      exited,
    };
  };
}

/** 標準入力の中身で `$1` のファイルを置き換えるシェルの文。`$2` は中身のバイト数で、途中で切れたら変えずに 1 で終わる */
export const receiveFile = (mode: string): string => `new="$1.$$"; cat > "$new" && [ "$(wc -c < "$new")" -eq "$2" ] && chmod ${mode} "$new" && mv -f "$new" "$1" || { rm -f "$new"; exit 1; }`;

/** 2 つの子プロセスの終わり方。先のものの標準出力は、後のものが読むので空になる */
type PipedResult = { readonly from: CommandResult; readonly to: CommandResult };
/** 同じコマンドを 2 つ打ち、先のものの標準出力を、後のものの標準入力へそのまま流す。中身は文字列にしない（tar を渡せる） */
export type PipeRunner = (from: readonly string[], to: readonly string[], opts: { input: string; timeoutMs: number }) => Promise<PipedResult>;

/** 本物の実行器。起動できないか、時間内に終わらなければ投げる（時間切れは `code: "ABORT_ERR"`） */
export function createPipeRunner(command: string, env?: NodeJS.ProcessEnv): PipeRunner {
  return async (from, to, { input, timeoutMs }) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const start = (args: readonly string[]) => {
      const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], signal, killSignal: "SIGKILL", ...(env === undefined ? {} : { env }) });
      // 先に終わった相手へ書いた失敗は、終了コードで分かる
      child.stdin.on("error", () => undefined);
      return child;
    };
    const source = start(from);
    const sink = start(to);
    const ended = (child: typeof source, stdout: Buffer[]): Promise<CommandResult> => {
      const stderr: Buffer[] = [];
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      return new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
      });
    };
    const out: Buffer[] = [];
    sink.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    source.stdout.pipe(sink.stdin);
    // 後のものが先に終わったら、先のものを書き込みで待たせない
    sink.on("close", () => source.stdout.destroy());
    source.stdin.end(input);
    const [first, second] = await Promise.all([ended(source, []), ended(sink, out)]);
    return { from: first, to: second };
  };
}

/** 今のプロセスと常駐サービスの終了に巻き込まれないよう、別のプロセスグループで Node.js のスクリプトを起こす。終わりは待たない */
export function spawnApart(nodePath: string, args: readonly string[]): void {
  spawn(nodePath, [...args], { detached: true, stdio: "ignore" }).unref();
}
