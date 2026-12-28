import type { CommandResult, CommandRunner } from "./command.ts";
import { type Mask, maskedResult, SECRETS_LOADER } from "./session-secrets.ts";

// nd ランタイムがコンテナの外から `docker exec` で打つ `ndf` を、会話の Bash と同じ環境で動かす（docs/nd-factory/detail/secrets.md の「動いているセッションへ後から渡す」）。
// `sh -c` は BASH_ENV も ~/.bashrc も読まないので、そのままでは渡したシークレットも、会話の中で入れたコマンドの場所も分からない（#2440）

/**
 * `sh` のスクリプトの、`ndf` を打つ前に置く。渡したシークレットを打つたびに読み、隣の user-path.sh（session.sh の `secrets-entry` が一緒に置く）で、
 * 利用者のコマンドの場所を PATH に足す。`ndf` の下で始まる bash にも、BASH_ENV で後から渡した組を読ませる。
 * 持つのはパスだけで、値は引数にも出力にも出ない。スクリプトの無いコンテナでは何もしない
 */
export const SESSION_ENV = `nd_l="\${ND_SECRETS_LOADER:-${SECRETS_LOADER}}"; nd_p="\${nd_l%/*}/user-path.sh"; [ ! -r "$nd_l" ] || { export BASH_ENV="$nd_l"; . "$nd_l"; }; [ ! -r "$nd_p" ] || . "$nd_p"; `;

/** `docker exec <コンテナ>` の後ろに置く、`ndf` を打つ引数 */
export const ndfInSession = (args: readonly string[]): string[] => ["sh", "-c", `${SESSION_ENV}exec ndf "$@"`, "sh", ...args];

/**
 * セッションのコンテナの中で `command` を打つ実行器。`target` は `docker exec` の、コンテナを指す引数（要るなら、その前に利用者の指定）。
 * `ndf` は渡したシークレットを読むので、理由として人へ見せる失敗の出力から値を伏せる。渡した値が分からなければ、出力を使わない
 */
export const sessionRunner =
  (docker: CommandRunner, target: readonly string[], command: string, maskOf: () => Promise<Mask | null>): CommandRunner =>
  async (args, { cwd, ...rest } = {}) => {
    const inside = command === "ndf" ? ndfInSession(args) : [command, ...args];
    const result = await docker(["exec", ...(cwd === undefined ? [] : ["--workdir", cwd]), ...(rest.input === undefined ? [] : ["--interactive"]), ...target, ...inside], rest);
    return command === "ndf" && result.code !== 0 ? maskedResult(result, (await maskOf()) ?? (() => "")) : result;
  };

/** 出力の全部から、渡したシークレットの値を伏せて返す実行器。渡した値が分からなければ、出力を返さずに投げる */
export const maskedRunner =
  (run: CommandRunner, maskOf: () => Promise<Mask | null>): CommandRunner =>
  async (args, opts) => {
    const result = await run(args, opts);
    const mask = await maskOf();
    return mask === null ? maskUnknown() : maskedResult(result, mask);
  };

/** 渡したシークレットの値が分からず、伏せられないので、出力を渡さない */
export const maskUnknown = (): never => {
  throw Object.assign(new Error("渡したシークレットの値が分かりません"), { code: "EMASK" });
};

/** 1 回打った出力の、伏せる前と後。masked は、渡した値が分からなければ null。失敗の出力は、raw でも伏せてある */
export type BothResult = { readonly raw: CommandResult; readonly masked: CommandResult | null };

/** 1 回打ち、渡したシークレットの値を伏せる前と後の両方の出力を返す実行器 */
export const bothRunner =
  (run: CommandRunner, maskOf: () => Promise<Mask | null>) =>
  async (...[args, opts]: Parameters<CommandRunner>): Promise<BothResult> => {
    const result = await run(args, opts);
    const mask = await maskOf().catch(() => null);
    const masked = mask === null ? null : maskedResult(result, mask);
    return { raw: result.code === 0 ? result : (masked ?? maskedResult(result, () => "")), masked };
  };
