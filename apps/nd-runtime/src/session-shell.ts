import { SECRETS_LOADER } from "./session-secrets.ts";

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
