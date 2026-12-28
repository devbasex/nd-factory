# ---- 設定の控え（docs/nd-factory/detail/settings-backup.md の「控えの書き出し」）。GitHub のログインだけをマウントした一時のコンテナで打つ ----

# 標準入力 {files: [{path, text}]} の控えを、ndf-home のリポジトリ $2 のブランチ $3 へ push し、既定のブランチへの Pull Request を作ってマージする。
# $4 は、このサーバーが前に控えを書いたコミットか、止めた控えを書き直すと決めた本人が見たコミット（無ければ空）。既定のブランチの控えがそこから変わっていれば（別のサーバーか人が書いた）、
# マージせずに Pull Request を開いたままにする。$3 はサーバーごとに決まり、このサーバーだけが進めるので、途中で落ちて打ち直しても Pull Request は増えない。
# 作業場所へ取り出さずにコミットを作り、リポジトリの中のシンボリックリンクをたどらない。
# 答えは標準出力の最後の 1 行の JSON で、書いたら {state: "written", commit, pull_number}、止めたら {state: "stopped", pull_number}
settings-backup)
  repo=$2 own=$3 wrote=${4-} title="設定の控えを書く"
  dir=$(mktemp -d)
  fresh=$dir/backup.git given=$dir/given.json
  cat > "$given"
  mapfile -t paths < <(jq -r '.files[].path' "$given")
  answer() { jq -cn --arg state "$1" --argjson pull_number "${2:-null}" --arg commit "${3-}" '$ARGS.named | if .commit == "" then del(.commit) else . end' && exit 0; }
  is_ancestor() { git -C "$fresh" merge-base --is-ancestor "$1" "$2"; }
  # コミット $1 の控えの項目が、書く中身と同じか。書いたサーバーと時刻は比べない。区切りの RS（0x1e）は、JSON の文にそのままでは現れない
  same_items() {
    local path
    for path in "${paths[@]}"; do git -C "$fresh" show "$1:$path" 2> /dev/null || true; printf '\x1e'; done \
      | jq -Rse --slurpfile given "$given" '(split("\u001e")[:-1] | map(try (fromjson | .items) catch null)) == [$given[0].files[].text | fromjson | .items]' > /dev/null
  }
  unchanged_since() { git -C "$fresh" cat-file -e "$1^{commit}" 2> /dev/null && git -C "$fresh" diff --quiet "$1" "$2" -- "${paths[@]}"; }
  # コミット $1 の控えが、このサーバーの書いたままか、本人が見たままか。1 度も書いていなければ、控えがまだ無いか。
  # マージした後に結果を返せなかったときのために、このサーバーのブランチの、マージ済みの先端とも比べる
  is_ours() {
    if [ -n "$wrote" ]; then
      unchanged_since "$wrote" "$1" && return
    elif [ -z "$(git -C "$fresh" ls-tree "$1" -- "${paths[@]}")" ]; then
      return
    fi
    [ -n "$own_tip" ] && is_ancestor "$own_tip" "$1" && unchanged_since "$own_tip" "$1"
  }
  must_be_writable "$repo"
  must_be_private "$repo"
  git clone -q --bare --no-tags -- "https://github.com/$repo.git" "$fresh" 2>&1 || fail 12 "git clone が失敗しました"
  base=$(git -C "$fresh" symbolic-ref --short HEAD)
  # Pull Request の宛て先が無いので、最初のコミットができるのを待つ
  head=$(git -C "$fresh" rev-parse -q --verify "refs/heads/$base") || fail 19 "$repo にまだコミットがありません"
  ! same_items "$head" || answer written '' "$head"
  tip=$(git -C "$fresh" rev-parse -q --verify "refs/heads/$own") || tip=
  # 人がこのブランチに足したコミットは、このサーバーが書いたものとみなさない
  own_tip=
  if [ -n "$tip" ] && [ "$(git -C "$fresh" log -1 --format=%s "$tip")" = "$title" ]; then own_tip=$tip; fi
  state=stopped
  if is_ours "$head"; then state=written; fi
  # 分かれた後に既定のブランチの控えが変わっていれば、そのままではマージがぶつかるので、今の先頭を親にして作り直す
  if [ -n "$own_tip" ] && ! is_ancestor "$own_tip" "$head" && same_items "$own_tip" && unchanged_since "$(git -C "$fresh" merge-base "$own_tip" "$head")" "$head"; then
    commit=$own_tip
  else
    # マージしていないブランチの先端も親にして、強制の push をせずに進める
    parents=(-p "$head")
    if [ -n "$tip" ] && ! is_ancestor "$tip" "$head"; then parents+=(-p "$tip"); fi
    export GIT_INDEX_FILE=$dir/index
    git -C "$fresh" read-tree "$head"
    for path in "${paths[@]}"; do
      blob=$(jq -j --arg path "$path" '.files[] | select(.path == $path) | .text' "$given" | git -C "$fresh" hash-object -w --stdin)
      git -C "$fresh" update-index --add --cacheinfo "100644,$blob,$path" || fail 1 "$path を置けません"
    done
    who=$(identity) || fail 10 "GitHub の利用者を読めません"
    tree=$(git -C "$fresh" write-tree)
    commit=$(git -C "$fresh" -c "user.name=${who%%$'\t'*}" -c "user.email=${who#*$'\t'}" commit-tree "$tree" "${parents[@]}" -m "$title") || fail 1 "コミットを作れません"
    push_to "$fresh" "$commit" "$own" 20
  fi
  number=$(gh pr list --repo "$repo" --head "$own" --base "$base" --state open --json number,isCrossRepository --jq '[.[] | select(.isCrossRepository | not)][0].number // empty' 2>&1) || fail 22 "$number"
  if [ -z "$number" ]; then
    url=$(gh pr create --repo "$repo" --head "$own" --base "$base" --title "$title" --body "nd-factory の設定の控えです。$base の控えが、このサーバーが前に書いた後に変わっていたときは、マージせずに開いたままにします。そのときにマージすると、$base の控えは、この Pull Request の中身に変わります。" 2>&1 | tail -n 1) || fail 22 "$url"
    number=${url##*/}
    [[ "$number" =~ ^[0-9]+$ ]] || fail 22 "$url"
  fi
  [ "$state" = written ] || answer stopped "$number"
  # 答えるのは、マージのコミットでなく、このサーバーが書いたコミット。比べた後にほかの控えがマージされていても、次に書くときに見つかる
  merged=$(gh pr merge "$number" --repo "$repo" --merge --match-head-commit "$commit" 2>&1) && answer written "$number" "$commit"
  git -C "$fresh" fetch -q origin "+refs/heads/$base:refs/heads/$base" 2> /dev/null || fail 22 "$merged"
  head=$(git -C "$fresh" rev-parse "refs/heads/$base")
  ! is_ancestor "$commit" "$head" || answer written "$number" "$commit"
  # 比べた後に、ほかの控えが先に入っていた
  is_ours "$head" || answer stopped "$number"
  fail 22 "$merged"
  ;;
