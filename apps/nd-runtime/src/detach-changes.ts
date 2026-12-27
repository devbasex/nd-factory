import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CommandResult, CommandRunner } from "./command.ts";
import { sha256OfFileOrNull } from "./install.ts";
import { containerImage, LABEL, REPOSITORY_LABEL, SESSION_LABEL, sessionNames } from "./session-containers.ts";
import { SESSION_IMAGE_NAMES } from "./session-image.ts";
import { isErrno } from "./state.ts";

// PC を切り離すときに、セッションの作業場所に残っている変更を数え、選ばれたとおりに push するか PC に書き出す（docs/nd-factory/pc-stop.md の「切り離す」）。
// 作業場所は読むだけでマウントし、WIP のコミットは一時の置き場に作る。作業場所は変わらないので、失敗してもやり直せ、数え直した値をそのまま比べられる。
// リポジトリの設定が指すコマンド（フィルター・hook など）は、GitHub のログインを渡す push では動かさない。数えるときに動いても、ログインもネットワークも無い

const WORK = "/work";
const GITHUB_LOGIN = "/nd-gh";
const SAVED = "/tmp/nd-detach";
const SHORT_MS = 60_000;
const COUNT_MS = 10 * 60_000;
const SAVE_MS = 30 * 60_000;
const REASON_LINES = 5;

/** 数えるときと残すときに共通の手順。サブモジュールも、それぞれ 1 つのリポジトリとして扱う */
const COMMON = `
export GIT_OPTIONAL_LOCKS=0 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1 LC_ALL=C
g() { git -c safe.directory='*' -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.quotePath=false "$@"; }
common_of() { g -C "$1" rev-parse --path-format=absolute --git-common-dir; }
# リポジトリ $1（共通の .git $2）の、ディスクにある作業ツリー
trees_of() {
  if [ -e "$1/.git" ]; then printf '%s\\0' "$1"; fi
  g -C "$1" worktree list --porcelain -z | while IFS= read -r -d '' line; do
    t=\${line#worktree }
    if [ "$t" != "$line" ] && [ "$t" != "$1" ] && [ "$t" != "$2" ] && [ -e "$t/.git" ]; then printf '%s\\0' "$t"; fi
  done
}
heads_of() { g -C "$1" worktree list --porcelain | sed -n 's/^HEAD //p' | { grep -v '^0*$' || true; }; }
stashes_of() { if g -C "$1" rev-parse -q --verify refs/stash > /dev/null; then g -C "$1" rev-list --walk-reflogs refs/stash; fi; }
status_of() { g -C "$1" status --porcelain --no-renames --untracked-files=all --ignore-submodules=dirty -z; }
loose_files() { find "$1" -mindepth 1 -maxdepth 1 ! -name .nd ! -exec test -e '{}/.git' \\; -print0; }
`;

/** 残っている変更を数える。`種類・場所・origin・未コミット・未 push・stash・数えられない所があるか・中身のハッシュ値` を NUL で区切って出す */
export const COUNT_SCRIPT = `set -uo pipefail
work=$1
${COMMON}
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
count_repo() {
  local tree=$1 common=$2 changes=0 commits=0 stashes=0 unknown=0 n heads t
  trees_of "$tree" "$common" > "$tmp/trees" || unknown=1
  stashes=$(stashes_of "$tree" | wc -l) || { stashes=0; unknown=1; }
  heads=$(heads_of "$tree") || unknown=1
  commits=$(g -C "$tree" rev-list --count --branches $heads --not --remotes) || { commits=0; unknown=1; }
  while IFS= read -r -d '' t; do
    n=$(status_of "$t" | tr -cd '\\0' | wc -c) || { n=0; unknown=1; }
    changes=$((changes + n))
  done < "$tmp/trees"
  digest=$({
    g -C "$tree" for-each-ref refs/heads refs/stash
    stashes_of "$tree"
    printf '%s\\n' "$heads"
    while IFS= read -r -d '' t; do
      while IFS= read -r -d '' line; do
        printf '%s\\n' "$t $line"
        stat -c '%s %y' -- "$t/\${line:3}"
      done < <(status_of "$t")
    done < "$tmp/trees"
  } 2> /dev/null | sha256sum)
  if [ $((changes + commits + stashes + unknown)) = 0 ]; then return 0; fi
  printf '%s\\0' repo "\${tree#"$work"/}" "$(g -C "$tree" config --get remote.origin.url)" "$changes" "$commits" "$stashes" "$unknown" "\${digest%% *}"
}
find "$work" -path "$work/.nd" -prune -o -path '*/node_modules' -prune -o -name .git -print0 -prune > "$tmp/repos" || exit 1
declare -A seen=()
while IFS= read -r -d '' at; do
  tree=\${at%/.git}
  if ! common=$(common_of "$tree"); then
    printf '%s\\0' repo "\${tree#"$work"/}" "" 0 0 0 1 unreadable
    continue
  fi
  if [ -n "\${seen[$common]-}" ]; then continue; fi
  seen[$common]=1
  case $common in */.git) if [ "$common" != "$at" ] && [ -d "$common" ]; then tree=\${common%/.git}; fi ;; esac
  count_repo "$tree" "$common"
done < "$tmp/repos"
n=$(loose_files "$work" | tr -cd '\\0' | wc -c) || exit 1
if [ "$n" != 0 ]; then
  digest=$(loose_files "$work" | xargs -0 -I '{}' find '{}' -printf '%p %s %T@\\n' | sha256sum)
  printf '%s\\0' files "" "" "$n" 0 0 0 "\${digest%% *}"
fi
# 前の作業場所をよけたもの（session.sh の fresh-work）。作業ツリーの .git が元の絶対パスを指していて Git としては読めないことがあるので、ファイルのまとまりとして数える
if [ -d "$work/.nd/earlier" ]; then
  find "$work/.nd/earlier" -mindepth 1 -maxdepth 1 -print0 | sort -z > "$tmp/earlier" || exit 1
  while IFS= read -r -d '' at; do
    n=$(find "$at" ! -type d -printf '\\0' | wc -c) || exit 1
    if [ "$n" = 0 ]; then continue; fi
    digest=$(find "$at" -printf '%p %s %T@\\n' | sha256sum) || exit 1
    printf '%s\\0' earlier "\${at#"$work"/}" "" "$n" 0 0 0 "\${digest%% *}"
  done < "$tmp/earlier"
fi
printf 'end\\0'
`;

/** リポジトリの外に置いたファイルか、よけてある前の作業場所の 1 つを、1 つの tar にする。引数は作業場所・置き場・よけた場所（リポジトリの外に置いたファイルなら空） */
export const PACK_FILES_SCRIPT = `set -euo pipefail
work=$1 out=$2 earlier=\${3-}
${COMMON}
mkdir -p "$out"
cd "$work"
if [ -n "$earlier" ]; then
  tar -cf "$out/files.tar" -C "\${earlier%/*}" "./\${earlier##*/}"
else
  loose_files . | tar --null -cf "$out/files.tar" --files-from=-
fi
cd "$out"
sha256sum files.tar
`;

/**
 * リポジトリ 1 つを残す。引数は push か export・作業場所・リポジトリの場所・新しいブランチの名前の頭・置き場・push 先の URL。
 * 未コミットの変更は作業ツリーごとに WIP のコミットに、どのリモートにも無いコミットと stash は、それぞれ新しいブランチにする
 */
export const SAVE_SCRIPT = `set -euo pipefail
shopt -s inherit_errexit
mode=$1 work=$2 tree=$2/$3 prefix=$4 out=$5 url=$6
${COMMON}
export GIT_AUTHOR_NAME=nd-runtime GIT_AUTHOR_EMAIL=nd-runtime@localhost GIT_COMMITTER_NAME=nd-runtime GIT_COMMITTER_EMAIL=nd-runtime@localhost
common=$(common_of "$tree")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo=$tmp/repo
g init -q --bare --object-format="$(g -C "$tree" rev-parse --show-object-format)" "$repo"
printf '%s\\n' "$common/objects" > "$repo/objects/info/alternates"
if [ -f "$common/shallow" ]; then cp "$common/shallow" "$repo/shallow"; fi
r() { g --git-dir="$repo" "$@"; }
g -C "$tree" for-each-ref --format='create %(refname) %(objectname)' refs/heads refs/remotes | r update-ref --stdin
mkdir -p "$out"
tips=()
trees_of "$tree" "$common" > "$tmp/trees"
# まだどのリモートにも、前に選んだものにも入っていないコミットだけを、新しいブランチにする
keep() {
  if [ "$(r rev-list --count "$1" --not --remotes \${tips[@]+"\${tips[@]}"})" = 0 ]; then return 0; fi
  tips+=("$1")
  r update-ref "refs/heads/$prefix-\${#tips[@]}" "$1"
}
wips=()
i=0
while IFS= read -r -d '' t; do
  i=$((i + 1))
  index=$(g -C "$t" rev-parse --path-format=absolute --git-path index)
  # 更新時刻もコピーする。新しくすると、Git が書き換えに気づけないファイルが出る
  if [ -f "$index" ]; then cp --preserve=timestamps "$index" "$tmp/index-$i"; fi
  w() { GIT_INDEX_FILE=$tmp/index-$i g -C "$t" --git-dir="$repo" --work-tree="$t" -c core.excludesFile="$common/info/exclude" "$@"; }
  head=$(g -C "$t" rev-parse -q --verify 'HEAD^{commit}') || head=
  # 元の設定を読まない一時のリポジトリで比べるので、フィルターは動かない
  w add -A
  now=$(w write-tree --missing-ok)
  before=$(if [ -n "$head" ]; then r rev-parse "$head^{tree}"; else r hash-object -w -t tree /dev/null; fi)
  if [ "$now" = "$before" ]; then continue; fi
  wip=$(r commit-tree \${head:+-p "$head"} -m "WIP: nd-factory から PC を切り離す前の、未コミットの変更" "$now")
  if [ "$mode" = export ]; then r diff --binary --no-ext-diff --no-textconv "$before" "$wip" > "$out/uncommitted-$((\${#wips[@]} + 1)).patch"; fi
  wips+=("$wip")
done < "$tmp/trees"
own=$(heads_of "$tree"; r for-each-ref --format='%(objectname)' refs/heads; stashes_of "$tree")
for commit in \${wips[@]+"\${wips[@]}"} $own; do keep "$commit"; done
# 引数の無い git push は、今のブランチを push してしまう
if [ "\${#tips[@]}" = 0 ]; then echo "残せる変更が見つかりませんでした" >&2; exit 1; fi
branches=()
for i in "\${!tips[@]}"; do branches+=("$prefix-$((i + 1))"); done
if [ "$mode" = push ]; then
  args=()
  # 新しいブランチとしてだけ push する。同じ名前のブランチがもうあれば、書き換えずに失敗する
  for b in "\${branches[@]}"; do args+=("--force-with-lease=refs/heads/$b:" "refs/heads/$b:refs/heads/$b"); done
  r -c credential.https://github.com.helper='!gh auth git-credential' push --quiet --atomic --no-verify "$url" "\${args[@]}" >&2
  printf '%s\\n' "\${branches[@]}"
else
  # 履歴が途中までの clone では、全部の履歴をまとめると戻せない。リモートに無い分だけにする
  if [ -f "$common/shallow" ] || g -C "$tree" config --get-regexp '^remote\\..*\\.promisor$' > /dev/null; then
    r bundle create --quiet "$out/repository.bundle" --branches --not --remotes
  else
    r bundle create --quiet "$out/repository.bundle" --branches
  fi
  r bundle verify --quiet "$out/repository.bundle" > /dev/null
  if [ -d "$common/lfs/objects" ]; then tar -cf "$out/lfs.tar" -C "$common" lfs; fi
  cd "$out"
  sha256sum -- *
fi
`;

/** 残し方。push する・PC に書き出す・捨てる */
export type LeftoverChoice = "push" | "export" | "discard";

/** 作業場所に残っている変更の 1 件 */
export type Leftover = {
  readonly key: string;
  readonly sessionId: string;
  /** セッションのメインリポジトリ。分からなければ空 */
  readonly repository: string;
  /** リポジトリ・リポジトリの外に置いたファイル・よけてある前の作業場所・中を読めなかった作業場所 */
  readonly kind: "repo" | "files" | "earlier" | "volume";
  /** 作業場所からの場所 */
  readonly path: string;
  /** GitHub の `owner/repo`。GitHub の origin が無ければ null で、push を選べない */
  readonly slug: string | null;
  readonly changes: number;
  readonly commits: number;
  readonly stashes: number;
  /** 数えられない所がある */
  readonly unknown: boolean;
  /** 中身のハッシュ値。選んだ後に変わっていないかを照らす */
  readonly digest: string;
};

export type ChangesDeps = {
  readonly machineId: string;
  readonly docker: CommandRunner;
};

/** origin の URL から `owner/repo` を読む。URL は token を含みうるので、ほかへ渡さない */
export function githubSlug(url: string): string | null {
  const m = /^(?:https:\/\/(?:[^/@]*@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url);
  return m?.[1] ?? null;
}

type Counted = Omit<Leftover, "key" | "sessionId" | "repository">;

/** 数える手順の出力を読む。最後まで動いていなければ null */
export function parseCounted(stdout: string): Counted[] | null {
  const fields = stdout.split("\0");
  if (fields.at(-2) !== "end") return null;
  const rows: Counted[] = [];
  for (let i = 0; i + 8 < fields.length; i += 8) {
    const [kind = "", path = "", url = "", changes = "", commits = "", stashes = "", unknown = "", digest = ""] = fields.slice(i, i + 8);
    rows.push({ kind: kind === "files" || kind === "earlier" ? kind : "repo", path, slug: githubSlug(url), changes: Number(changes), commits: Number(commits), stashes: Number(stashes), unknown: unknown !== "0", digest: [digest, changes, commits, stashes, unknown].join(" ") });
  }
  return rows;
}

/** 選べる残し方 */
export function choicesOf(item: Leftover): readonly LeftoverChoice[] {
  if (item.kind === "volume") return ["discard"];
  return item.kind === "repo" && item.slug !== null ? ["push", "export", "discard"] : ["export", "discard"];
}

const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");

async function docker(deps: ChangesDeps, args: readonly string[], timeoutMs = SHORT_MS): Promise<CommandResult | null> {
  return await deps.docker(args, { timeoutMs }).catch(() => null);
}

/** 一時のコンテナに使うイメージ。セッションのコンテナが無くなっていれば、PC にあるセッションのイメージを使う */
async function imageFor(deps: ChangesDeps, sessionId: string): Promise<string | null> {
  const own = await containerImage(deps.docker, sessionNames(sessionId, deps.machineId).container, SHORT_MS);
  if (own !== null) return own;
  const listed = await docker(deps, ["image", "ls", "--format", "{{.ID}}", SESSION_IMAGE_NAMES.session]);
  return listed?.code === 0 ? (lines(listed.stdout)[0] ?? null) : null;
}

/**
 * 作業場所を読むだけでマウントした一時のコンテナの引数。ホストのパスは渡さない。
 * セッションの中の Docker が別の利用者で作ったファイルも数え漏らさないよう、すべて読める権限だけを持たせる
 */
const runArgs = (deps: ChangesDeps, sessionId: string, more: readonly string[], image: string, script: string, args: readonly string[]): string[] => [
  ...["run", "--init", "--label", `${LABEL}.machine=${deps.machineId}`, "--label", `${LABEL}.role=detach`, "--security-opt", "no-new-privileges", "--user", "0", "--cap-drop", "ALL", "--cap-add", "DAC_READ_SEARCH"],
  ...["--mount", `type=volume,src=${sessionNames(sessionId, deps.machineId).work},dst=${WORK},readonly`, ...more],
  ...[image, "bash", "-c", script, "bash", ...args],
];

async function leftoversOf(deps: ChangesDeps, sessionId: string, repository: string): Promise<Leftover[]> {
  const image = await imageFor(deps, sessionId);
  const counted = image === null ? null : await docker(deps, runArgs(deps, sessionId, ["--rm", "--network", "none"], image, COUNT_SCRIPT, [WORK]), COUNT_MS);
  const rows = counted?.code === 0 ? parseCounted(counted.stdout) : null;
  const found: Counted[] = rows ?? [{ kind: "volume", path: "", slug: null, changes: 0, commits: 0, stashes: 0, unknown: true, digest: "unreadable" }];
  return found.map((row) => ({ ...row, key: `${sessionId} ${row.kind} ${row.path}`, sessionId, repository }));
}

/** このPC のすべてのセッションの作業場所に残っている変更。Docker を呼べなければ null。中を読めなかった作業場所も、数えられないものとして 1 件にする */
export async function readLeftovers(deps: ChangesDeps): Promise<Leftover[] | null> {
  const mine = ["--filter", `label=${LABEL}.machine=${deps.machineId}`];
  const volumes = await docker(deps, ["volume", "ls", ...mine, "--format", `{{.Name}}\t{{.Label "${SESSION_LABEL}"}}`]);
  const containers = await docker(deps, ["ps", "--all", ...mine, "--format", `{{.Label "${SESSION_LABEL}"}}\t{{.Label "${REPOSITORY_LABEL}"}}`]);
  if (volumes?.code !== 0 || containers?.code !== 0) return null;
  const repositories = new Map(lines(containers.stdout).flatMap((line): [string, string][] => {
    const [session = "", repository = ""] = line.split("\t");
    return repository === "" ? [] : [[session, repository]];
  }));
  const sessions = lines(volumes.stdout).flatMap((line) => {
    const [name = "", session = ""] = line.split("\t");
    return session !== "" && name === sessionNames(session, deps.machineId).work ? [session] : [];
  });
  return (await Promise.all(sessions.map(async (session) => await leftoversOf(deps, session, repositories.get(session) ?? "")))).flat();
}

/** 残した結果。`where` は push したブランチか、書き出したフォルダ */
export type Saved = { readonly ok: true; readonly where: readonly string[] } | { readonly ok: false; readonly reason: string };

const failed = (result: CommandResult | null): Saved => ({ ok: false, reason: result === null ? "Docker を呼べないか、時間内に終わりませんでした" : lines(result.stderr).slice(-REASON_LINES).join("\n") || `終了コード ${result.code}` });

/** 新しいブランチへ push する。`prefix` はブランチの名前の頭 */
export async function pushLeftover(deps: ChangesDeps, item: Leftover, prefix: string): Promise<Saved> {
  const { auth } = sessionNames(item.sessionId, deps.machineId);
  const image = await imageFor(deps, item.sessionId);
  // 無いボリュームをマウントすると、Docker がラベルの無いものを作る
  if (image === null || (await docker(deps, ["volume", "inspect", auth]))?.code !== 0) return { ok: false, reason: "このPC のセッションが使う GitHub のログインが見つかりません" };
  const login = ["--rm", "--mount", `type=volume,src=${auth},dst=${GITHUB_LOGIN},volume-subpath=gh,readonly`, "--env", `GH_CONFIG_DIR=${GITHUB_LOGIN}`];
  const pushed = await docker(deps, runArgs(deps, item.sessionId, login, image, SAVE_SCRIPT, ["push", WORK, item.path, prefix, SAVED, `https://github.com/${item.slug ?? ""}.git`]), SAVE_MS);
  return pushed?.code === 0 ? { ok: true, where: lines(pushed.stdout).map((branch) => `${item.slug ?? ""} の ${branch}`) } : failed(pushed);
}

/** 新しいフォルダを用意する。同じ名前があれば番号を付け、前に書き出したものを上書きしない */
async function freshFolder(parent: string, name: string): Promise<string> {
  await mkdir(parent, { recursive: true, mode: 0o700 });
  for (let i = 1; ; i += 1) {
    const path = join(parent, i === 1 ? name : `${name}-${i}`);
    try {
      await mkdir(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }
  }
}

/** フォルダの名前。リポジトリの名前か場所の最後。よけてある前の作業場所は、よけた時刻 */
function folderName(item: Leftover): string {
  if (item.kind === "files") return "files";
  const last = (item.path.split("/").at(-1) ?? "").replace(/[^\w.-]/g, "-").replace(/^\.+/, "");
  return item.kind === "earlier" ? `earlier-${last}` : last || "repository";
}

/** `parent` の下の新しいフォルダに書き出す。一時のコンテナの中で作ってから `docker cp` で取り出し、ハッシュ値が同じことを確かめる */
export async function exportLeftover(deps: ChangesDeps, item: Leftover, prefix: string, parent: string): Promise<Saved> {
  const image = await imageFor(deps, item.sessionId);
  if (image === null) return { ok: false, reason: "セッションのイメージが見つかりません" };
  const name = `nd-detach-${item.sessionId}`;
  const clean = async (): Promise<unknown> => await docker(deps, ["rm", "--force", name]);
  await clean();
  const [script, args] = item.kind === "files" || item.kind === "earlier" ? [PACK_FILES_SCRIPT, [WORK, SAVED, item.path]] : [SAVE_SCRIPT, ["export", WORK, item.path, prefix, SAVED, ""]];
  let folder: string | null = null;
  try {
    const packed = await docker(deps, runArgs(deps, item.sessionId, ["--name", name, "--network", "none"], image, script, args), SAVE_MS);
    if (packed?.code !== 0) return failed(packed);
    folder = await freshFolder(parent, folderName(item));
    const copied = await docker(deps, ["cp", `${name}:${SAVED}/.`, folder], SAVE_MS);
    const files = lines(packed.stdout).map((line) => ({ sha256: line.slice(0, 64), file: line.slice(66) }));
    const same = await Promise.all(files.map(async ({ sha256, file }) => (await sha256OfFileOrNull(join(folder ?? "", file))) === sha256));
    if (copied?.code === 0 && files.length > 0 && same.every(Boolean)) return { ok: true, where: [folder] };
    await rm(folder, { recursive: true, force: true });
    return copied?.code === 0 ? { ok: false, reason: "書き出したファイルが途中で切れています" } : failed(copied);
  } catch (error) {
    if (folder !== null) await rm(folder, { recursive: true, force: true });
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    await clean();
  }
}
