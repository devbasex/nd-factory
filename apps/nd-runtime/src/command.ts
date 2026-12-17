import { spawn } from "node:child_process";

export type CommandResult = { code: number; stdout: string; stderr: string };
type CommandOptions = {
  input?: string;
  timeoutMs?: number;
  /** 打つ作業ディレクトリ */
  cwd?: string;
  /** 止める合図。来たら子プロセスを止めて投げる */
  signal?: AbortSignal;
};

/**
 * 決まったコマンドを引数で打つ。終了コードを持って終わったときは結果で返し、起動できない（コマンドが無い）・打ち切ったときだけ投げる。
 * 投げる値は、コマンドが無ければ `code: "ENOENT"`、打ち切りなら `code: "ETIMEDOUT"`、止める合図なら `code: "ABORT_ERR"` を持つ
 */
export type CommandRunner = (args: readonly string[], opts?: CommandOptions) => Promise<CommandResult>;

/** 本物の実行器。`killSignal` は打ち切るときに子へ送るシグナル */
export function createCommandRunner(command: string, killSignal: NodeJS.Signals = "SIGKILL"): CommandRunner {
  return (args, opts = {}) =>
    new Promise<CommandResult>((resolve, reject) => {
      const child = spawn(command, [...args], { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let settled = false;
      const settle = (done: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        done();
      };
      const giveUp = (message: string, code: string): void =>
        settle(() => {
          child.kill(killSignal);
          // 孫のプロセスが残っても、出力のパイプでこのプロセスの終わりを待たせない
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          reject(Object.assign(new Error(message), { code }));
        });
      const onAbort = (): void => giveUp(`${command} を止めました`, "ABORT_ERR");
      const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => giveUp(`${command} が時間内に終わりませんでした`, "ETIMEDOUT"), opts.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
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
