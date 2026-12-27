# 削除で失われるものを数える。セッションのボリュームを読むだけの一時のコンテナで打ち、リポジトリの設定が指すコマンドを動かさない
unsaved)
  changes=0 commits=0 stashes=0 unknown=false
  export GIT_OPTIONAL_LOCKS=0
  g() { git -c safe.directory='*' -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }
  while IFS= read -r -d '' gitdir; do
    repo=${gitdir%/.git}
    { n=$(g -C "$repo" stash list | wc -l) && stashes=$((stashes + n)); } || unknown=true
    # どのリモートのブランチにも、タグにも無いコミット。どの作業場所の先頭も数える
    { heads=$(g -C "$repo" worktree list --porcelain | sed -n 's/^HEAD //p' | grep -v '^0*$' || true) && n=$(g -C "$repo" rev-list --count --branches $heads --not --remotes) && commits=$((commits + n)); } || unknown=true
    while IFS= read -r tree; do
      if [ -d "$tree" ]; then
        { n=$(g -C "$tree" status --porcelain --untracked-files=all | wc -l) && changes=$((changes + n)); } || unknown=true
      fi
    done < <(g -C "$repo" worktree list --porcelain | sed -n 's/^worktree //p')
  done < <(find "$work" -path "$work/.nd" -prune -o -path '*/node_modules' -prune -o -name .git -type d -print0)
  # リポジトリの外に置いたファイル
  n=$(find "$work" -mindepth 1 -maxdepth 1 ! -name .nd ! -exec test -e '{}/.git' \; -print | wc -l)
  jq -cn --argjson changes "$((changes + n))" --argjson commits "$commits" --argjson stashes "$stashes" --argjson unknown "$unknown" '$ARGS.named'
  ;;
