import type { Readable } from "node:stream";

// 手元の OS とのやり取りの口。コマンドの部品はこの型だけを受け、本物の実装は main.ts が作る。テストは偽の実装で差し替える

export type ExecResult = {
  code: number;
  /** 標準出力と標準エラーを合わせたもの（失敗の表示に使う） */
  output: string;
};

export type Io = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  uid: number;
  /** 今動いている Node.js の絶対パス（版数が入ることがある。サービスと hook に書くパスは `stableNodePath` が決める） */
  execPath: string;
  /** 今の Node.js を起動したときに使ったパス。常駐サービスに書いてあるパスと同じで、Node.js を更新しても残ることがある */
  nodePath: string;
  /** 打った配布物（`nd-runtime.mjs`）のパス */
  scriptPath: string;
  /** 標準入力（`register` の token を受ける） */
  stdin: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  /** 人が端末で打っている（標準入力が端末）。偽のとき、`ask` で確認を取れない */
  interactive: boolean;
  out(line: string): void;
  err(line: string): void;
  /** 1 行の入力を受ける（確認の質問に使う） */
  ask(question: string): Promise<string>;
  /** 子プロセスを打つ。失敗は終了コードで返し、起動できないときだけ投げる */
  exec(command: string, args: readonly string[]): Promise<ExecResult>;
};
