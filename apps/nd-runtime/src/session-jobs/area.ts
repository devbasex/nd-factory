import type { AreaJobs, ChannelArea, DockerOperation } from "@nd-factory/contracts/runtime-channel";
import type { CommandRunner } from "../command.ts";
import type { RelayFileReader } from "../session-handoffs.ts";
import type { SharedRead } from "../session-status.ts";

// セッションの仕事の、機能のまとまりごとのファイルが使う形。まとまりのファイルは、仕事の実装（`createJobs`）と `UNKNOWN_RESULTS` を書き出す

export type SessionJobsDeps = {
  /** セッションのコンテナの中で、コマンドを打つ実行器 */
  readonly runnerOf: (sessionId: string, command: string) => CommandRunner;
  /** 出力の全部から、渡したシークレットの値を伏せて返す実行器。伏せるのは本体で、コンテナの部分は伏せた後の出力だけを受ける */
  readonly maskedRunnerOf: (sessionId: string, command: string) => CommandRunner;
  /** 承認とキューの読み取りが、同じきっかけで打つ同じコマンドを 1 回にし、出力を共にする実行器。出力を覚えるのも伏せるのも本体（session-status.ts） */
  readonly sharedRunnerOf: (sessionId: string, command: string, shared: SharedRead) => CommandRunner;
  /** Docker の決めた操作を 1 つ行い、結果を返す。断られたか行えなければ投げる。コンテナの部分では本体に頼み、`timeoutMs` まで待つ */
  readonly operate: (operation: DockerOperation, timeoutMs: number) => Promise<unknown>;
  /** セッションの共有ディレクトリ（ボリューム nd-relay）のファイルを読む */
  readonly readRelayFile: RelayFileReader;
  readonly signal?: AbortSignal | undefined;
};

/**
 * もう一度行うと二重に効きうる仕事の、行えたかが分からないときの結果。頼んだ後に答えを受けられなくても、本体の中の実装でやり直さない。
 * ここに無い仕事は、読むだけか、くり返しても同じ結果になるので、やり直す
 */
export type UnknownResults<A extends ChannelArea> = { readonly [N in keyof AreaJobs<A>]?: AreaJobs<A>[N] extends (...args: never) => Promise<infer R> ? R : never };
