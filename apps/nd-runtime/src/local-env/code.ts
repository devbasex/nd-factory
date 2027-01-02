import type { CommandRunner } from "../command.ts";
import { START_MS } from "../session-containers.ts";
import { checked, guardArgs, LocalEnvFailure } from "./containers.ts";

// セッションの作業場所からの、コードの受け取り（docs/nd-factory/local-environment.md の「コードの渡し方」）。
// セッションのボリュームは、写す間だけ、読むだけでマウントする。動いている間もマウントすると、セッションのボリュームを消せない

/** 写す元 */
export type CodeSource = {
  /** セッションの作業場所のボリュームと、それをマウントする場所。ワークツリーは絶対パスで元のリポジトリを指すので、セッションと同じ場所にする */
  readonly volume: string;
  readonly mount: string;
  /** リポジトリの根の絶対パス */
  readonly path: string;
  /** git と GNU の道具の入ったイメージ（セッションのイメージ） */
  readonly image: string;
};

/** コードの写しの上限（バイト） */
const CODE_BYTES_MAX = 2 * 1024 ** 3;
/** 上限を超えたときの、手順の終了コード */
const TOO_LARGE = 4;
const DESTINATION = "/nd-code";
/** 前に写したファイルの一覧。写し先に置き、消えたファイルを選ぶのに使う */
const LISTED = ".nd-code-files";

/**
 * 写すファイルの一覧を `$tmp/new` に作り、tar にする関数を決める。一覧は、Git が追うファイルと無視の対象でない新しいファイルだけで、親のフォルダも並べる。
 * フォルダの中身は辿らない（サブモジュールの中の、無視の対象のファイルを拾わない）。リポジトリの設定からコマンドを起こさせない
 */
const LIST = `set -euo pipefail
export LC_ALL=C
cd -- "$1"
tmp=$(mktemp -d)
listed() { git -c safe.directory='*' -c core.fsmonitor=false ls-files -z "$@" | sort -zu; }
listed --cached --others --exclude-standard > "$tmp/all"
listed --deleted > "$tmp/deleted"
{ printf '.\\0'; comm -z -23 "$tmp/all" "$tmp/deleted"; } | sed -zn ':a;p;s|/[^/]*$||;ta' | sort -zu > "$tmp/new"
pack() { tar --create --file=- --no-recursion --numeric-owner "$@" --null --files-from="$tmp/new"; }
size() { { pack 2> "$tmp/err" || true; } | head -c "$(($1 + 1))" | wc -c; }
`;
const SIZE = `${LIST}
size "$2"
`;
const COPY = `${LIST}
uid=$2; gid=$3; max=$4; to=${DESTINATION}
[ "$(size "$max")" -le "$max" ] || exit ${TOO_LARGE}
if [ -f "$to/${LISTED}" ]; then
  # アプリが作ったファイルの残るフォルダは消せないので、そのまま残す
  comm -z -23 <(sort -zu "$to/${LISTED}") "$tmp/new" | sort -zr | (cd "$to" && xargs -0r rm -df -- 2> /dev/null) || true
fi
pack --owner="$uid" --group="$gid" | tar --extract --file=- --directory="$to" --numeric-owner --same-owner --same-permissions
rm -f -- "$to/${LISTED}"
cp -- "$tmp/new" "$to/${LISTED}"
`;
/** 組み立ての文脈。Dockerfile は、検査した中身を標準入力から受けて入れる（検査の後に書き換えられたものを使わない） */
export const CONTEXT_DOCKERFILE = ".nd-local-env.Dockerfile";
const CONTEXT = `${LIST}
cat > "$tmp/${CONTEXT_DOCKERFILE}"
pack --owner=0 --group=0 --directory="$PWD" > "$tmp/context.tar"
tar --append --file="$tmp/context.tar" --owner=0 --group=0 --directory="$tmp" "${CONTEXT_DOCKERFILE}"
cat "$tmp/context.tar"
`;
/** Git が追うか、無視の対象でない Dockerfile だけを読む */
const READ = `${LIST}
grep -zqxF -- "$2" "$tmp/new" && [ -f "$2" ] && cat -- "$2"
`;

/** 写す手順の `docker run`。どこにもつながず、元は読むだけにする */
const sourceRun = ({ volume, mount, path, image }: CodeSource, caps: readonly string[], script: string, extra: readonly string[], args: readonly string[]): string[] => [
  ...["run", "--rm", "--interactive", "--network", "none", ...guardArgs(512, 256), "--user", "0", ...caps.flatMap((cap) => ["--cap-add", cap])],
  ...["--volume", `${volume}:${mount}:ro`, ...extra, "--entrypoint", "bash", image, "-c", script, "nd-code", path, ...args],
];

/** 手順は上限を 1 バイト超えた所で数えるのをやめるので、今の値は下限になる */
const codeTooLarge = (maxBytes: number): LocalEnvFailure => new LocalEnvFailure("code_too_large", [], { now: Math.floor(maxBytes / 1024 ** 2) + 1, limit: Math.floor(maxBytes / 1024 ** 2), unit: "MB", reduce: "shrink" });

/** 写すコードの大きさ（バイト）。上限を超えていれば code_too_large を投げる */
export async function codeBytes(docker: CommandRunner, source: CodeSource, maxBytes = CODE_BYTES_MAX): Promise<number> {
  const bytes = Number(checked(await docker(sourceRun(source, ["DAC_READ_SEARCH"], SIZE, [], [String(maxBytes)]), { timeoutMs: START_MS }), "copy_failed").stdout);
  if (bytes > maxBytes) throw codeTooLarge(maxBytes);
  return bytes;
}

/** コードをボリューム `to` へ写す。`owner` は、アプリのイメージの利用者（`<uid>:<gid>`） */
export async function copyCode(docker: CommandRunner, source: CodeSource, to: string, owner: string, maxBytes = CODE_BYTES_MAX): Promise<void> {
  const [uid = "0", gid = "0"] = owner.split(":");
  const args = sourceRun(source, ["CHOWN", "DAC_OVERRIDE", "FOWNER"], COPY, ["--volume", `${to}:${DESTINATION}`], [uid, gid, String(maxBytes)]);
  const result = await docker(args, { timeoutMs: START_MS });
  if (result.code === TOO_LARGE) throw codeTooLarge(maxBytes);
  checked(result, "copy_failed");
}

/** リポジトリの中の Dockerfile を読む。Git が追わず、無視の対象のものと、無いものは断る */
export async function readDockerfile(docker: CommandRunner, source: CodeSource, path: string): Promise<string> {
  const result = await docker(sourceRun(source, ["DAC_READ_SEARCH"], READ, [], [path]), { timeoutMs: START_MS });
  if (result.code !== 0) throw new LocalEnvFailure("dockerfile", [`${path}: not_found`]);
  return result.stdout;
}

/** 組み立ての文脈の tar を標準出力へ書く `docker run` の引数 */
export const contextRunArgs = (source: CodeSource): string[] => sourceRun(source, ["DAC_READ_SEARCH"], CONTEXT, [], []);
