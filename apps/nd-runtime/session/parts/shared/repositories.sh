# 移ってきた worktree（メインディレクトリを除く）の依存パッケージを、NDF が worktree を用意するときと同じ手順で入れる。失敗しても次へ進み、理由は .nd/carry-deps.log に残す
install_deps() {
  local gitdir worktree
  while IFS= read -r -d '' gitdir; do
    while IFS= read -r worktree; do
      [ ! -d "$worktree" ] || (cd "${gitdir%/.git}" && with_secrets ndf worktree deps "$worktree" --if-unprepared) || true
    done < <(quiet_git -C "${gitdir%/.git}" worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2)
  done < <(find "$work" -mindepth 2 -maxdepth 2 -name .git -type d -print0)
}
# リポジトリ $1 をブランチ $2（空なら既定のブランチ）で取得する。もうあれば何もしない。途中で止まった取得を、済んだものと取り違えない
fetch_repo() {
  local dir who
  dir=$(clone_dir "$1")
  [ ! -d "$dir" ] || return 0
  rm -rf "$work/.nd/clone"
  git clone ${2:+--branch "$2"} -- "https://github.com/$1.git" "$work/.nd/clone" 2>&1 || return 1
  who=$(identity 2> /dev/null) && {
    git config --global user.name "${who%%$'\t'*}"
    git config --global user.email "${who#*$'\t'}"
  }
  mv "$work/.nd/clone" "$dir"
}
# 公開リポジトリでは、書き込み権限のある人が作成した Issue だけを開発する。絞るのは NDF（設定 queue.authors の既定）で、
# リポジトリ $1 の設定がだれの Issue でも流すようにしていれば真。公開かを読めなければ、公開とみなす
open_to_all() {
  [ "$(gh api "repos/$1" --jq .private 2> /dev/null)" != true ] && jq -e '.queue.authors == "all"' "$(clone_dir "$1")/.ndf/release.json" > /dev/null 2>&1
}
# 写しにあるサブリポジトリを取得する。取得できなければ、理由を残して次へ進む
clone_subs() {
  local repo
  forget_subs
  while IFS= read -r repo; do
    [ -n "$repo" ] || continue
    if fetch_repo "$repo" '' > /dev/null; then
      clear_sub "$repo" clone_failed
    else
      echo "サブリポジトリ $repo を取得できませんでした" >&2
      note_sub "$repo" clone_failed
    fi
  done < <(project_repos sub)
}
