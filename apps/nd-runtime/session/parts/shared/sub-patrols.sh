# サブリポジトリを計画へ加えるときの、流してよい Issue の範囲（ndf supervisor --scope）。新しい clone には個人設定の queue.scope が無く、
# 付けないと、そのリポジトリの Issue がすべて流れる（#1161）
sub_scope=label:nd-factory-needs
# NDF が、サブリポジトリごとの巡回の設定（主リポジトリの queue.sub_patrols）を受ける版なら真。設定のファイルが壊れていても答えられるよう、キーの一覧で見る。何も答えない版は受けない。
# 前の印（queue.sub_repository）も知っている版（12.18.0・12.19.0）は、まだ印でサブリポジトリを見分けるので、受けない版とみなす。
# 受ける版では、どのリポジトリがサブリポジトリで何を巡回するかを NDF がその設定から決め、マージされた値も NDF が計画の周ごとに読み直すので、clone には何も書かない（#2684）
takes_sub_patrols() { ndf settings schema 2> /dev/null < /dev/null | jq -es '[.[].items[]?.key] | index("queue.sub_patrols") != null and index("queue.sub_repository") == null' > /dev/null 2>&1; }
# 巡回の設定を受けない版の NDF で、サブリポジトリの clone $1 をサブリポジトリとして扱わせ、課題発見などを自動で始めさせない（#2194）。
# clone の個人設定（scope が local）に値がもうあれば、人が巡回を戻したもの（false）を含めて書き換えない（#2682）。
# この設定の無い版（12.8.0 より前）は断るので、記録に残して範囲だけで続ける
mark_sub() {
  [ "$(cd "$1" && ndf settings get queue.sub_repository 2> /dev/null < /dev/null | jq -r '.items[0].scope' 2> /dev/null)" != local ] || return 0
  (cd "$1" && ndf settings set queue.sub_repository true --scope local --by nd-factory) >> "$work/.nd/join.log" 2>&1 < /dev/null || true
}
# 巡回の値がメインのリポジトリに入るのを待って、計画に加えていないサブリポジトリ $1 の印。人が計画から外したものと見分ける。中身は、値を書く Pull Request の番号（まだ作れていなければ空）
awaiting_mark() { echo "$work/.nd/awaiting-patrol-${1##*/}"; }
# 主リポジトリの clone $1 の queue.sub_patrols（無ければ null）。読めなければ失敗する
read_sub_patrols() { (cd "$1" && ndf settings get queue.sub_patrols) 2> /dev/null < /dev/null | jq -ce '[.items[0] | select(has("value")) | .value | select(. == null or type == "object")] | if length == 1 then . else empty end' | jq -c '.[0]'; }
# 標準入力のリポジトリ（1 行 1 つ）のうち、queue.sub_patrols の値 $1 に名前の無いもの。NDF と同じく、大文字と小文字を区別しない
without_patrol() { jq -Rr --argjson values "$1" '. as $repo | select($values // {} | keys | any(ascii_downcase == ($repo | ascii_downcase)) | not)'; }
# サブリポジトリ（$2 から後）のうち、メインのリポジトリ $1 に名前を書いてよいもの。メインが private なら全部、そうでなければ public と確かめられたものだけ。公開の範囲を読めなければ、書かない側に倒す
nameable_subs() {
  local main repo
  main=$(gh api "repos/$1" --jq .visibility) || main=''
  for repo in "${@:2}"; do
    if [ "$main" = private ] || [ "$(gh api "repos/$repo" --jq .visibility)" = public ]; then
      echo "$repo"
    else
      echo "$1 が private と確かめられず、$repo も public と確かめられないので、「巡回しない」を自動では書きません。名前を公開してよければ、人が queue.sub_patrols に値を書きます" >&2
    fi
  done
}
# 計画に加えないサブリポジトリ（1 行 1 つ）と、そのうち計画から外せなかったものがあるか
held='' unleft=''
# 巡回の設定を受ける NDF で、値の無いサブリポジトリを held に入れて計画に加えず、「巡回しない」を書く Pull Request を裏で作る（session-claude.md の「プロジェクトの設定の写し」）。
# NDF は値の無いサブリポジトリでも棚卸しと文書の巡回を始めるので、計画を起こす前に打つ。値を読めなければ、どれも加えないだけにする
hold_subs() {
  local main values repo pulls=()
  held=$(project_repos sub) unleft=''
  if [ -z "$held" ] || ! takes_sub_patrols; then held=''; settle_subs; return 0; fi
  main=$(project_repos main)
  values=$(read_sub_patrols "$(clone_dir "$main")") || {
    echo "$main の queue.sub_patrols を読めないので、サブリポジトリを計画へ加えません" >&2
    settle_subs
    while IFS= read -r repo; do note_unplanned "$repo" patrols_unread; done <<< "$held"
    return 0
  }
  held=$(without_patrol "$values" <<< "$held")
  settle_subs
  [ -n "$held" ] || return 0
  leave_held
  while IFS= read -r repo; do
    [ -s "$(awaiting_mark "$repo")" ] || pulls+=("$repo")
  done <<< "$held"
  [ "${#pulls[@]}" = 0 ] || setsid -f bash "$0" sub-patrols-request "$main" "${pulls[@]}" > /dev/null 2>&1 < /dev/null
}
# held のうち、計画にあるものを外し、値を待つ印と理由を置く。人が外したものには置かない
leave_held() {
  local supervisor status repo dir mark
  unleft='' supervisor=$(supervisor_name)
  status=$(ndf "$supervisor" --status 2> /dev/null) || {
    unleft=yes
    while IFS= read -r repo; do note_unplanned "$repo" patrol_unset; done <<< "$held"
    return 0
  }
  while IFS= read -r repo; do
    dir=$(clone_dir "$repo") mark=$(awaiting_mark "$repo")
    case "$(jq -r --arg d "$dir" '[.metrics.repos[]? | select(.repo == $d)][0] | if . == null then "out" elif .leaving == true then "leaving" else "in" end' <<< "$status")" in
    in) if (cd "$dir" && ndf "$supervisor" --leave) >> "$work/.nd/join.log" 2>&1 < /dev/null; then touch "$mark"; else unleft=yes; note_unplanned "$repo" leave_failed; continue; fi ;;
    out) [ -e "$work/.nd/planned-${dir##*/}" ] || touch "$mark" ;;
    esac
    if [ -e "$mark" ]; then note_unplanned "$repo" patrol_unset; else clear_sub "$repo" patrols_unread patrol_unset leave_failed; fi
  done <<< "$held"
}
