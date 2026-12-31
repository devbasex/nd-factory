# サブリポジトリ $1 を取得か計画へ加えられない理由の記録（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）。サブリポジトリごとに今の理由を 1 つだけ持つ。
# nd ランタイムがキューと一緒に読み（session-queues.ts）、会話とフロントに出す。種類（code）は contracts の subProblemCode
sub_problem() { echo "$work/.nd/sub-problem-${1##*/}"; }
# 理由 $2 を残す。同じ理由なら、初めて起きた時刻を保つために書き直さない。残せなくても、次のサブリポジトリへ進む
note_sub() {
  local file
  file=$(sub_problem "$1")
  ! jq -e --arg repo "$1" --arg code "$2" '.repository == $repo and .code == $code' "$file" > /dev/null 2>&1 || return 0
  mkdir -p "$work/.nd"
  { jq -nc --arg repo "$1" --arg code "$2" '{repository: $repo, code: $code, at: (now | floor | todate)}' > "$work/.nd/noting-sub.$$" && mv "$work/.nd/noting-sub.$$" "$file"; } || echo "$1 の理由を残せませんでした" >&2
}
# 計画へ加えない理由 $2 を残す。取得できていないサブリポジトリでは、先に直す取得の理由を残したままにする
note_unplanned() { [ ! -d "$(clone_dir "$1")/.git" ] || note_sub "$1" "$2"; }
# 理由が $2 から後のどれかなら消す。挙げなければ、どの理由でも消す
clear_sub() {
  local file
  file=$(sub_problem "$1")
  [ -e "$file" ] || return 0
  [ "$#" -gt 1 ] && ! jq -e '.code | IN($ARGS.positional[])' "$file" --args "${@:2}" > /dev/null 2>&1 || rm -f "$file"
}
# プロジェクトから外したサブリポジトリの理由を消す
forget_subs() {
  local subs file
  subs=$(project_repos sub)
  for file in "$work"/.nd/sub-problem-*; do
    [ ! -e "$file" ] || grep -Fqx -- "$(jq -r .repository "$file" 2> /dev/null)" <<< "$subs" || rm -f "$file"
  done
}
# 取得できたサブリポジトリの取得の理由と、held に無いサブリポジトリの巡回の値の理由を消す
settle_subs() {
  local repo
  while IFS= read -r repo; do
    [ -n "$repo" ] || continue
    [ ! -d "$(clone_dir "$repo")/.git" ] || clear_sub "$repo" clone_failed
    grep -Fqx -- "$repo" <<< "$held" || clear_sub "$repo" patrols_unread patrol_unset leave_failed
  done < <(project_repos sub)
}
