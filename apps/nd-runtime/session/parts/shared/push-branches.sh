# 止める前の支度の push（docs/nd-factory/detail/session-restarts.md の「止める前の支度と強制」）。作業場所の clone ごとに、コミット済みで push していない
# 自分のブランチを、同じ名前のブランチへ push する。保護されたブランチ（develop・main・既定のブランチ）へは push せず、強制の push もしない。
# フックは動かさない。push できなかったブランチを、1 行に 1 つ {repository, branch, reason} で出す。$1 はリポジトリごとの上限の秒
push_branches() {
  local gitdir repo base branch out reason
  while IFS= read -r -d '' gitdir; do
    repo=${gitdir%/.git}
    base=$(quiet_git -C "$repo" symbolic-ref --short refs/remotes/origin/HEAD 2> /dev/null || true)
    base=${base#origin/}
    while IFS= read -r branch; do
      ! interrupted || return 0
      [ -n "$branch" ] && [ "$(quiet_git -C "$repo" rev-list --count "refs/heads/$branch" --not --remotes=origin 2> /dev/null || echo 0)" != 0 ] || continue
      if [ "$branch" = develop ] || [ "$branch" = main ] || [ "$branch" = "$base" ]; then
        reason=protected
      elif out=$(timeout "$1" env GIT_TERMINAL_PROMPT=0 git -c safe.directory='*' -c core.hooksPath=/dev/null -C "$repo" push --quiet origin "refs/heads/$branch:refs/heads/$branch" 2>&1 < /dev/null); then
        continue
      else
        case "$out" in *"[rejected]"* | *"[remote rejected]"*) reason=rejected ;; *) reason=failed ;; esac
      fi
      jq -cn --arg repository "${repo##*/}" --arg branch "$branch" --arg reason "$reason" '$ARGS.named'
    done < <(quiet_git -C "$repo" for-each-ref --format='%(refname:lstrip=2)' refs/heads)
  done < <(find "$work" -mindepth 2 -maxdepth 2 -name .git -type d -print0)
}
